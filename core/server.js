'use strict';

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const { createOptionalPostgresJobRuntime } = require('./core/postgres-job-runtime');
const { buildPersistedJob, recoverPersistedJob } = require('./core/postgres-job-lifecycle');
const postgresRuntime = createOptionalPostgresJobRuntime({ Pool });
const app = express();

// CORS: allow configured origins only. Same-origin requests do not need CORS headers.
const allowedOrigins = new Set(
  (process.env.STORYFORGE_ALLOWED_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000')
    .split(',').map(origin => origin.trim()).filter(Boolean)
);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  }
  if (req.method === 'OPTIONS') {
    if (origin && !allowedOrigins.has(origin)) return res.sendStatus(403);
    return res.sendStatus(204);
  }
  next();
});
// Basic hardening headers. Deployment should still use TLS and a reverse proxy.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use(express.json({ limit: '2mb' }));


// Learning API (kept from the original server).
const { createLearningRouter } = require('./storyforge-learning');
app.use('/api/learning', createLearningRouter());
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));


const BASE = (process.env.AGNES_BASE_URL || 'https://apihub.agnes-ai.com').replace(/\/$/, '');
const MODEL = process.env.AGNES_VIDEO_MODEL || 'agnes-video-2.5-flash';
const KEY = process.env.AGNES_API_KEY;


// In-memory stores. Data resets on a server restart; use a database for persistence.
const jobs = new Map();
const generationRequests = new Map();
const reviews = new Map();
const feedbackItems = new Map();
const revisionPlans = new Map();
const versions = new Map();
const videoApprovals = new Map();

const GENERATION_LIMIT = 3;
const GENERATION_WINDOW_MS = 60 * 60 * 1000;
const MAX_PROVIDER_STATUS_CHECKS = 15;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000];
const now = () => Date.now();
const id = prefix => `${prefix}_${now()}_${crypto.randomBytes(4).toString('hex')}`;
const providerReady = () => Boolean(KEY && KEY.trim());

// Persist only statuses allowed by the existing Neon schema. The lifecycle
// helper maps temporary UI states such as retry_wait to durable processing.
async function persistJobSnapshot(job, eventType, message, metadata = {}) {
  if (!postgresRuntime) return null;
  return postgresRuntime.syncJob(buildPersistedJob(job), eventType, message, metadata);
}

async function persistJobSnapshotSafely(job, eventType, message, metadata = {}) {
  if (!postgresRuntime) return null;
  try {
    return await persistJobSnapshot(job, eventType, message, metadata);
  } catch (error) {
    // Provider work already accepted by Agnes must not be misreported as a
    // provider failure merely because a later telemetry write failed.
    console.error('[StoryForge] PostgreSQL status update failed:', error.message);
    return null;
  }
}

async function persistJobSettings(job) {
  if (!postgresRuntime) return null;
  return postgresRuntime.store.updateJob(job.jobId, {
    settings: {
      model: job.model,
      seconds: job.seconds,
      aspectRatio: job.aspectRatio,
      videoKey: job.videoKey || job.jobId,
      versionId: job.versionId || null
    }
  });
}

async function persistJobSettingsSafely(job) {
  try {
    return await persistJobSettingsSafely(job);
  } catch (error) {
    // The core job row is already durable. Do not strand it in queued state
    // because optional review/version metadata could not be refreshed.
    console.error('[StoryForge] Could not refresh persisted job settings:', error.message);
    return null;
  }
}


async function apiFetch(url, opts = {}) {
  const response = await fetch(url, {
    signal: opts.signal || AbortSignal.timeout(90_000),
    ...opts,
    headers: {
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
      ...(opts.headers || {})
    }
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { data = { raw }; }
  if (!response.ok) {
    const message = data?.message || data?.error || raw.slice(0, 300);
    const error = new Error(`Provider ${response.status}: ${message}`);
    error.status = response.status;
    error.providerData = data;
    throw error;
  }
  return data;
}


async function submitWithQueueRetries(job) {
  const prompt = job.prompt;
  let retries = 0;
  while (true) {
    const attemptNumber = retries + 1;
    job.status = retries ? 'retrying' : 'submitting';
    job.retryCount = retries;
    job.attempts = attemptNumber;
    job.startedAt = job.startedAt || now();
    job.updatedAt = now();

    // A durable attempt must exist before the provider is called. If Neon is
    // unavailable, this throws and the request is not sent to Agnes.
    if (postgresRuntime) await postgresRuntime.startAttempt(job, attemptNumber, 'agnes');

    try {
      const data = await apiFetch(`${BASE}/v1/videos`, {
        method: 'POST',
        body: JSON.stringify({
          model: MODEL,
          prompt,
          mode: 'text',
          seconds: String(job.seconds),
          size: '720P',
          aspect_ratio: job.aspectRatio
        })
      });
      const videoId = data.video_id || data.id;
      if (!videoId) throw new Error('Provider response did not include video_id.');
      job.videoId = videoId;
      job.status = 'processing';
      job.providerData = data;
      job.currentAttempt = attemptNumber;
      job.updatedAt = now();

      await persistJobSnapshotSafely(job, 'provider_submitted', 'Agnes accepted the generation request', {
        attemptNumber, providerJobId: videoId
      });
      if (postgresRuntime) {
        try {
          await postgresRuntime.finishAttempt(job, attemptNumber, {
            status: 'submitted', providerJobId: videoId
          });
        } catch (error) {
          console.error('[StoryForge] Could not close provider submission attempt:', error.message);
        }
      }
      return;
    } catch (error) {
      if (postgresRuntime) {
        try {
          await postgresRuntime.finishAttempt(job, attemptNumber, {
            status: 'failed', errorMessage: error.message
          });
        } catch (persistError) {
          console.error('[StoryForge] Could not record failed provider attempt:', persistError.message);
        }
      }

      const queueFull = error.status === 503 && /queue\s+is\s+full/i.test(error.message);
      if (!queueFull || retries >= RETRY_DELAYS_MS.length) {
        job.status = 'failed';
        job.error = queueFull
          ? 'The video provider queue is still full after automatic retries. Please try again later.'
          : error.message;
        job.providerData = error.providerData || null;
        job.updatedAt = now();
        await persistJobSnapshotSafely(job, 'job_failed', job.error, { attemptNumber });
        return;
      }

      const delay = RETRY_DELAYS_MS[retries++];
      job.status = 'retry_wait';
      job.retryCount = retries;
      job.retryAfterMs = delay;
      job.updatedAt = now();
      await persistJobSnapshotSafely(job, 'provider_queue_retry', 'Provider queue is full; retry scheduled', {
        attemptNumber, nextAttempt: attemptNumber + 1, delayMs: delay
      });
      await sleep(delay);
    }
  }
}

function safeJob(job) {
  return {
    jobId: job.jobId, status: job.status, error: job.error,
    retryCount: job.retryCount, retryAfterMs: job.retryAfterMs,
    model: job.model, createdAt: job.createdAt, updatedAt: job.updatedAt,
    videoId: job.videoId, videoUrl: job.videoUrl, progress: job.progress,
    statusChecks: job.statusChecks, monitoringLimitReached: job.monitoringLimitReached,
    versionId: job.versionId, videoKey: job.videoKey
  };
}


function ensureVideo(videoKey, initialUrl = null) {
  let record = reviews.get(videoKey);
  if (!record) {
    record = {
      videoKey,
      createdAt: now(),
      updatedAt: now(),
      videoUrl: initialUrl,
      feedback: [],
      versions: [],
      approvedVersionId: null
    };
    reviews.set(videoKey, record);
    const first = {
      versionId: id('ver'), videoKey, versionNumber: 1,
      parentVersionId: null, jobId: null, videoUrl: initialUrl,
      prompt: null, notes: 'Original video', changedScenes: [],
      status: initialUrl ? 'available' : 'created', approved: false, createdAt: now()
    };
    versions.set(videoKey, [first]);
    record.versions.push(first.versionId);
  } else if (initialUrl && !record.videoUrl) {
    record.videoUrl = initialUrl;
    record.updatedAt = now();
  }
  return record;
}
function getVersionList(videoKey) {
  return versions.get(videoKey) || [];
}
function latestVersion(videoKey) {
  const list = getVersionList(videoKey);
  return list[list.length - 1] || null;
}
function makeVersion(videoKey, data = {}) {
  const list = getVersionList(videoKey);
  const parent = data.parentVersionId ? list.find(v => v.versionId === data.parentVersionId) : latestVersion(videoKey);
  const v = {
    versionId: id('ver'), videoKey,
    versionNumber: list.length + 1,
    parentVersionId: parent?.versionId || null,
    jobId: data.jobId || null,
    videoUrl: data.videoUrl || null,
    prompt: data.prompt || null,
    notes: data.notes || '',
    changedScenes: Array.isArray(data.changedScenes) ? data.changedScenes : [],
    status: data.status || 'generating',
    approved: false,
    createdAt: now()
  };
  list.push(v);
  versions.set(videoKey, list);
  const record = ensureVideo(videoKey);
  record.versions.push(v.versionId);
  record.updatedAt = now();
  return v;
}
function attachJobToVersion(job, version) {
  if (!version) return;
  job.videoKey = version.videoKey;
  job.versionId = version.versionId;
  version.jobId = job.jobId;
}
async function createJob({ prompt, seconds = 8, aspectRatio = '16:9', videoKey = null, version = null }) {
  const timestamp = now();
  const jobId = id('sf');
  const job = {
    jobId, model: MODEL, provider: 'agnes', prompt, seconds,
    aspectRatio, status: 'queued', retryCount: 0, attempts: 0,
    videoKey: videoKey || null,
    createdAt: timestamp, updatedAt: timestamp,
    statusChecks: 0, monitoringLimitReached: false,
  };
  if (version) attachJobToVersion(job, version);

  // Persist first and adopt Neon UUID before exposing the job to the UI.
  if (postgresRuntime) {
    await postgresRuntime.createPersistedJob(job, {
      provider: 'agnes',
      maxAttempts: RETRY_DELAYS_MS.length + 1,
      settings: {
        model: MODEL, seconds, aspectRatio,
        videoKey: job.videoKey,
        versionId: job.versionId || null
      }
    });
  }

  if (version) attachJobToVersion(job, version);
  jobs.set(job.jobId, job);
  return job;
}

function launchJob(job, version = null) {
  submitWithQueueRetries(job).catch(async error => {
    job.status = 'failed';
    job.error = error.message || 'Unexpected backend error.';
    job.updatedAt = now();
    await persistJobSnapshotSafely(job, 'job_failed', job.error, { source: 'backend' });
    if (version) version.status = 'failed';
  });
}


// StoryForge compatibility endpoint: deterministic local planner/chat, not a live AI model.
const { splitStoryIntoScenes } = require('./storyforge-local-planner');
app.post('/api/storyforge', (req, res) => {
  const action = String(req.body?.action || '').toLowerCase();
  if (action === 'health') return res.json({ ok: true, status: 'ready', mode: 'local-planner', aiConnected: false, source: 'local-backend' });
  if (action === 'analyze') {
    const story = String(req.body?.story || '').trim();
    if (!story) return res.status(400).json({ error: 'Please provide a story to analyze.' });
    const scenes = splitStoryIntoScenes(story);
    const summary = story.replace(/\r/g, '').split(/(?<=[.!?])\s+|\n+/).map(x => x.trim()).filter(Boolean).slice(0, 4).join(' ');
    return res.json({ ok: true, source: 'local-backend', mode: 'heuristic', aiConnected: false, summary, scenes, reply: `The bundled backend created ${scenes.length} editable scene cards using a local heuristic planner. This is not AI analysis; please review and edit the scenes.` });
  }
  if (action === 'chat') {
    const message = String(req.body?.message || '').trim();
    if (!message) return res.status(400).json({ error: 'Please provide a message.' });
    return res.json({ ok: true, source: 'local-backend', mode: 'local-assistant', aiConnected: false, reply: 'Your note was received by the StoryForge backend. This bundled endpoint is a local helper, not a live AI model. Use the scene editor for precise changes, or connect a real AI service separately.' });
  }
  return res.status(400).json({ error: 'Unsupported action. Use health, analyze, or chat.' });
});


// Health check. Database status is informational; local in-memory mode remains
// available when DATABASE_URL is not configured.
app.get('/api/health', async (_req, res) => {
  const database = postgresRuntime ? await postgresRuntime.health() : { ok: false, status: 'not_configured' };
  res.json({
    ok: true, providerConfigured: providerReady(), model: MODEL,
    mode: providerReady() ? 'provider' : 'setup-required',
    persistenceEnabled: Boolean(postgresRuntime),
    databaseStatus: database.status,
    monitoringMaxChecks: MAX_PROVIDER_STATUS_CHECKS
  });
});


// Create a video generation job
app.post('/api/generate', async (req, res) => {
  const timestamp = now();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const recent = (generationRequests.get(ip) || []).filter(t => timestamp - t < GENERATION_WINDOW_MS);
  if (recent.length >= GENERATION_LIMIT) {
    generationRequests.set(ip, recent);
    return res.status(429).json({ error: 'Generation limit reached for this hour. Please wait before trying again.' });
  }
  if (!providerReady()) return res.status(503).json({ error: 'Video API is not configured. Add AGNES_API_KEY to the server environment.' });
  const prompt = String(req.body?.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: 'Please enter a story or scene prompt.' });
  if (prompt.length > 12000) return res.status(413).json({ error: 'Prompt is too long. Keep it under 12,000 characters.' });
  const requestedSeconds = Number(req.body.seconds);
  const seconds = [4, 8, 12].includes(requestedSeconds) ? requestedSeconds : 8;
  const aspectRatio = ['16:9', '9:16', '1:1'].includes(req.body.aspect_ratio) ? req.body.aspect_ratio : '16:9';
  recent.push(timestamp); generationRequests.set(ip, recent);
  let job;
  try {
    job = await createJob({ prompt, seconds, aspectRatio });
    // Register the original generation as Version 1 so review/version routes work from its jobId.
    ensureVideo(job.jobId);
    const originalVersion = getVersionList(job.jobId)[0];
    originalVersion.jobId = job.jobId;
    originalVersion.prompt = prompt;
    originalVersion.status = 'generating';
    job.videoKey = job.jobId;
    job.versionId = originalVersion.versionId;
    await persistJobSettingsSafely(job);
  } catch (error) {
    console.error('[StoryForge] Could not create durable generation job:', error.message);
    return res.status(503).json({ error: 'StoryForge could not save this generation job. Please try again.' });
  }
  launchJob(job);
  res.json({ jobId: job.jobId, videoKey: job.jobId, versionId: job.versionId, status: job.status, model: MODEL });
});


// Job status. The 15-check limit affects monitoring only; it does NOT cancel provider generation.
app.get('/api/jobs/:jobId', async (req, res) => {
  let job = jobs.get(req.params.jobId);
  // Older pre-PostgreSQL job IDs are custom strings, not UUIDs. Do not send
  // those values through PostgreSQL's UUID cast when looking up a missed Map entry.
  const isDatabaseJobId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.jobId);
  if (!job && postgresRuntime && isDatabaseJobId) {
    try {
      const row = await postgresRuntime.getJob(req.params.jobId);
      if (row) {
        job = recoverPersistedJob(row, { model: MODEL });
        jobs.set(job.jobId, job);
      }
    } catch (error) {
      console.error('[StoryForge] Could not read persisted generation job:', error.message);
      return res.status(503).json({ error: 'Generation status is temporarily unavailable.' });
    }
  }
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  if (!job.videoId || ['queued', 'submitting', 'retrying', 'retry_wait', 'failed'].includes(job.status)) return res.json(safeJob(job));
  if (job.status === 'completed') return res.json(safeJob(job));
  
  // Prevent concurrent duplicate provider checks for a single job.
  if (job.statusCheckPromise) {
    try { await job.statusCheckPromise; } catch { /* handled by the request below */ }
    return res.json(safeJob(job));
  }
  job.statusChecks++;
  job.statusCheckPromise = (async () => {
    const params = new URLSearchParams({ video_id: job.videoId, model_name: job.model });
    const data = await apiFetch(`${BASE}/agnesapi?${params}`);
    const providerStatus = String(data.status || '').toLowerCase();
    const url = data.url || data.video_url || data.output?.url || data.result?.url;

if (['completed', 'complete', 'success', 'succeeded', 'done'].includes(providerStatus)) {
  if (url) {
    job.status = 'completed';
    job.videoUrl = url;
    job.providerData = data;

    if (job.versionId && job.videoKey) {
      const v = getVersionList(job.videoKey).find(x => x.versionId === job.versionId);
      if (v) {
        v.videoUrl = url;
        v.status = 'available';
      }

      const record = ensureVideo(job.videoKey, url);
      record.videoUrl = url;
      record.updatedAt = now();
    } 
  } else {
    job.status = 'processing';
    job.providerData = data;
    job.error = null;
  }
} else if (['failed', 'error', 'cancelled'].includes(providerStatus)) {
  job.status = 'failed';
  job.error = data.error || data.message || 'Video generation failed';
  job.providerData = data;

  if (job.versionId && job.videoKey) {
    const v = getVersionList(job.videoKey).find(x => x.versionId === job.versionId);
    if (v) v.status = 'failed';
  }
} else {
  job.status = 'processing';
  job.progress = Number(data.progress) || 0;
  job.providerData = data;
}

job.updatedAt = now();
    if (job.status === 'completed') job.completedAt = job.completedAt || now();
    await persistJobSnapshotSafely(job,
      job.status === 'completed' ? 'job_completed' : job.status === 'failed' ? 'job_failed' : 'provider_status_updated',
      job.status === 'completed' ? 'Video generation completed' : job.status === 'failed' ? job.error : 'Provider status checked',
      { providerStatus }
    );
      
  })();
  try { await job.statusCheckPromise; res.json(safeJob(job)); }
  catch (error) { res.status(502).json({ error: error.message, jobId: job.jobId, status: job.status }); }
  finally { job.statusCheckPromise = null; }
});


// Video review workspace data. videoKey can be the original jobId or a generated videoKey.
app.get('/api/videos/:videoKey/review', (req, res) => {
  const key = req.params.videoKey;
  const record = ensureVideo(key);
  const list = getVersionList(key);
  res.json({ videoKey: key, videoUrl: record.videoUrl, feedback: record.feedback,
    versions: list, approvedVersionId: record.approvedVersionId, updatedAt: record.updatedAt });
});


// Save user feedback (whole-video or scene-specific).
app.post('/api/videos/:videoKey/feedback', (req, res) => {
  const key = req.params.videoKey;
  const text = String(req.body?.text || req.body?.feedback || '').trim();
  if (!text) return res.status(400).json({ error: 'Feedback text is required.' });
  const record = ensureVideo(key, req.body?.videoUrl || null);
  const feedback = {
    feedbackId: id('fb'), videoKey: key,
    scope: req.body?.sceneId ? 'scene' : 'video',
    sceneId: req.body?.sceneId ? String(req.body.sceneId) : null,
    category: String(req.body?.category || 'general').slice(0, 80),
    text, createdAt: now(), status: 'submitted'
  };
  feedbackItems.set(feedback.feedbackId, feedback);
  record.feedback.push(feedback); record.updatedAt = now();
  res.status(201).json(feedback);
});


// Feedback analysis. This is a transparent local rules-based plan, not an LLM call.
app.post('/api/videos/:videoKey/analyze-feedback', (req, res) => {
  const key = req.params.videoKey;
  const record = ensureVideo(key);
  const requestedIds = Array.isArray(req.body?.feedbackIds) ? req.body.feedbackIds : record.feedback.map(f => f.feedbackId);
  const selected = record.feedback.filter(f => requestedIds.includes(f.feedbackId));
  if (!selected.length) return res.status(400).json({ error: 'No saved feedback selected to analyze.' });
  const plan = {
    planId: id('plan'), videoKey: key, createdAt: now(), status: 'awaiting_confirmation',
    items: selected.map((f, index) => ({
      itemId: `item_${index + 1}`, feedbackId: f.feedbackId,
      scope: f.scope, sceneId: f.sceneId, category: f.category,
      instruction: f.text,
      action: f.sceneId ? 'Revise the specified scene using the feedback.' : 'Apply this feedback across the video where relevant.'
    })),
    note: 'This plan is assembled from saved feedback using local rules. It has not been reviewed by an AI model.'
  };
  revisionPlans.set(plan.planId, plan);
  res.json(plan);
});


// Apply a confirmed feedback plan by creating a new generation/version. The prior version remains intact.
app.post('/api/videos/:videoKey/revisions', async (req, res) => {
  if (!providerReady()) return res.status(503).json({ error: 'Video API is not configured. Add AGNES_API_KEY to the server environment.' });
  const key = req.params.videoKey;
  const planId = String(req.body?.planId || '');
  const plan = revisionPlans.get(planId);
  if (!plan || plan.videoKey !== key) return res.status(404).json({ error: 'Revision plan not found for this video.' });
  if (req.body?.confirm !== true) return res.status(400).json({ error: 'Set confirm=true to start the revision generation.' });
  const parentVersionId = req.body?.parentVersionId || latestVersion(key)?.versionId || null;
  const parent = getVersionList(key).find(v => v.versionId === parentVersionId) || latestVersion(key);
  const feedbackText = plan.items.map(item => `${item.sceneId ? `Scene ${item.sceneId}: ` : ''}${item.instruction}`).join('\n');
  const originalPrompt = parent?.prompt || String(req.body?.originalPrompt || 'Create the requested video.');
  const revisionPrompt = `${originalPrompt}\n\nREVISION REQUESTS (apply these changes while preserving the rest of the story, style, and continuity):\n${feedbackText}`;
  const seconds = Math.max(4, Math.min(12, Number(req.body.seconds) || 8));
  const aspectRatio = ['16:9', '9:16', '1:1'].includes(req.body.aspect_ratio) ? req.body.aspect_ratio : '16:9';
  const version = makeVersion(key, { parentVersionId: parent?.versionId, prompt: revisionPrompt, notes: `Revision from feedback plan ${planId}`, changedScenes: plan.items.map(i => i.sceneId).filter(Boolean) });
  let job;
  try {
    job = await createJob({ prompt: revisionPrompt, seconds, aspectRatio, videoKey: key, version });
    await persistJobSettingsSafely(job);
  } catch (error) {
    version.status = 'failed';
    console.error('[StoryForge] Could not create durable revision job:', error.message);
    return res.status(503).json({ error: 'StoryForge could not save this revision job. Please try again.' });
  }
  plan.status = 'applied'; plan.appliedAt = now(); plan.createdVersionId = version.versionId;
  launchJob(job, version);
  res.status(202).json({ jobId: job.jobId, status: job.status, version, plan });
});


// List versions
app.get('/api/videos/:videoKey/versions', (req, res) => res.json({ videoKey: req.params.videoKey, versions: getVersionList(req.params.videoKey) }));
app.get('/api/videos/:videoKey/versions/:versionId', (req, res) => {
  const version = getVersionList(req.params.videoKey).find(v => v.versionId === req.params.versionId);
  if (!version) return res.status(404).json({ error: 'Version not found.' });
  res.json(version);
});
// Restore is a new active pointer/version entry, preserving historical records.
app.post('/api/videos/:videoKey/versions/:versionId/restore', (req, res) => {
  const key = req.params.videoKey;
  const source = getVersionList(key).find(v => v.versionId === req.params.versionId);
  if (!source) return res.status(404).json({ error: 'Version not found.' });
  const record = ensureVideo(key, source.videoUrl);
  record.activeVersionId = source.versionId;
  record.videoUrl = source.videoUrl || record.videoUrl;
  record.updatedAt = now();
  res.json({ restored: true, videoKey: key, activeVersionId: source.versionId, videoUrl: source.videoUrl, note: 'Restored by setting the active version pointer; original version history is preserved.' });
});
// Compare two version metadata records (not frame-by-frame video analysis).
app.post('/api/videos/:videoKey/compare', (req, res) => {
  const key = req.params.videoKey;
  const list = getVersionList(key);
  const a = list.find(v => v.versionId === req.body?.versionA);
  const b = list.find(v => v.versionId === req.body?.versionB);
  if (!a || !b) return res.status(404).json({ error: 'Both version IDs must exist for this video.' });
  res.json({ videoKey: key, versionA: a, versionB: b,
    comparison: { versionNumbers: [a.versionNumber, b.versionNumber], notes: [a.notes, b.notes], changedScenes: [...new Set([...a.changedScenes, ...b.changedScenes])], promptsDiffer: a.prompt !== b.prompt, urlsDiffer: a.videoUrl !== b.videoUrl },
    note: 'Metadata comparison only; this endpoint does not inspect video frames or audio.' });
});
// Approve a version
app.post('/api/videos/:videoKey/approve', (req, res) => {
  const key = req.params.videoKey;
  const versionId = String(req.body?.versionId || latestVersion(key)?.versionId || '');
  const version = getVersionList(key).find(v => v.versionId === versionId);
  if (!version) return res.status(404).json({ error: 'Version not found.' });
  if (version.status !== 'available' || !version.videoUrl) return res.status(409).json({ error: 'Only a completed video version can be approved.' });
  const record = ensureVideo(key, version.videoUrl);
  for (const v of getVersionList(key)) v.approved = false;
  version.approved = true;
  record.approvedVersionId = versionId; record.updatedAt = now();
  videoApprovals.set(key, { versionId, approvedAt: now() });
  res.json({ approved: true, videoKey: key, versionId, approvedAt: videoApprovals.get(key).approvedAt });
});

// Start server
const PORT = process.env.PORT || 3000;
if (require.main === module) app.listen(PORT, () => console.log(`StoryForge running on port ${PORT}`));
module.exports = { app, jobs, reviews, versions, revisionPlans };
