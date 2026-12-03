'use strict';

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { createOptionalPostgresJobRuntime } = require('./core/postgres-job-runtime');
const { createPostgresStore } = require('./core/postgres-store');
const { recoverPersistedJob } = require('./core/postgres-job-lifecycle');
const { createLearningRouter } = require('./storyforge-learning');
const { splitStoryIntoScenes } = require('./storyforge-local-planner');
const { requestPolo, poloConfigured } = require('./polo-adapter');

const app = express();
const sharedPostgresStore = createPostgresStore();
const postgresRuntime = createOptionalPostgresJobRuntime({ database: sharedPostgresStore });
const DATABASE_CONFIGURED = Boolean(postgresRuntime);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const JOB_PROVIDER = 'agnes';
// One initial submission plus seven delayed retries for transient queue-full responses.
const MAX_JOB_ATTEMPTS = 8;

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
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use(express.json({ limit: '2mb' }));
app.use('/api/learning', createLearningRouter());
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
// Backward-compatible entry for the original prompt route. Studio is the maintained prompt workflow.
app.get('/prompt.html', (_req, res) => res.redirect('/studio.html'));

const BASE = (process.env.AGNES_BASE_URL || 'https://apihub.agnes-ai.com').replace(/\/$/, '');
const MODEL = process.env.AGNES_VIDEO_MODEL || 'agnes-video-2.5-flash';
const KEY = process.env.AGNES_API_KEY;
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
// Backoff totals 22.5 minutes. The retry is limited to Agnes' explicit 503 queue-full response.
const RETRY_DELAYS_MS = [30000, 60000, 120000, 240000, 300000, 300000, 300000];
const now = () => Date.now();
const id = prefix => `${prefix}_${now()}_${crypto.randomBytes(4).toString('hex')}`;
const providerReady = () => Boolean(KEY && KEY.trim());

function isSafeHttpUrl(value) {
  try {
    const parsed = new URL(String(value));
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

async function apiFetch(url, opts = {}) {
  const response = await fetch(url, {
    ...opts,
    signal: opts.signal || AbortSignal.timeout(90000),
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', ...(opts.headers || {}) }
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

function jobSettings(job) {
  return {
    model: job.model || MODEL,
    seconds: job.seconds || 8,
    aspectRatio: job.aspectRatio || '16:9',
    videoKey: job.videoKey || job.jobId,
    versionId: job.versionId || null,
    initializedForSubmission: job.initializedForSubmission === true,
    retryPending: job.retryPending === true,
    retryAfterMs: Number.isFinite(job.retryAfterMs) ? job.retryAfterMs : 0,
    retryScheduledAt: Number.isFinite(job.retryScheduledAt) ? job.retryScheduledAt : null
  };
}

async function persistJob(job, eventType = 'job_updated', message = null, metadata = {}) {
  if (!postgresRuntime) return null;
  job.settings = jobSettings(job);
  return postgresRuntime.syncJob({
    ...job,
    provider: JOB_PROVIDER,
    providerJobId: job.videoId || job.providerJobId || null,
    resultUrl: job.videoUrl || null,
    errorMessage: job.error || null,
    attempts: Number.isInteger(job.attempts) ? job.attempts : 0,
    maxAttempts: job.maxAttempts || MAX_JOB_ATTEMPTS,
    settings: job.settings
  }, eventType, message, metadata);
}

async function finishPersistedAttempt(job, attemptNumber, outcome) {
  if (!postgresRuntime || attemptNumber < 1) return;
  await postgresRuntime.finishAttempt(job, attemptNumber, outcome);
}

async function submitWithQueueRetries(job) {
  let retries = Number.isInteger(job.attempts) && job.attempts > 0 ? job.attempts : 0;
  if (job.status === 'retry_wait' && job.retryPending === true) {
    const elapsed = job.retryScheduledAt ? Math.max(0, now() - job.retryScheduledAt) : 0;
    const remaining = Math.max(0, (Number(job.retryAfterMs) || 0) - elapsed);
    if (remaining > 0) await sleep(remaining);
  }
  while (true) {
    const attemptNumber = retries + 1;
    job.status = retries ? 'retrying' : 'submitting';
    job.retryCount = retries;
    job.retryPending = false;
    job.retryAfterMs = 0;
    job.retryScheduledAt = null;
    job.attempts = attemptNumber;
    job.startedAt = job.startedAt || now();
    job.updatedAt = now();

    if (postgresRuntime) {
      try {
        await postgresRuntime.startAttempt(job, attemptNumber, JOB_PROVIDER);
        await persistJob(job, 'submission_attempt_started', 'Agnes submission attempt started', { attemptNumber });
      } catch (error) {
        job.status = 'failed';
        job.error = 'The generation could not start because its attempt could not be recorded in PostgreSQL.';
        job.updatedAt = now();
        console.error('[StoryForge] Could not persist attempt start:', error.message);
        try { await persistJob(job, 'persistence_failed', job.error, { attemptNumber }); } catch {}
        return;
      }
    }

    let data;
    let videoId;
    try {
      data = await apiFetch(`${BASE}/v1/videos`, {
        method: 'POST',
        body: JSON.stringify({ model: MODEL, prompt: job.prompt, mode: 'text', seconds: String(job.seconds), size: '720P', aspect_ratio: job.aspectRatio })
      });
      videoId = data.video_id || data.id;
      if (!videoId) throw new Error('Provider response did not include video_id.');
    } catch (error) {
      try { await finishPersistedAttempt(job, attemptNumber, { status: 'failed', errorMessage: error.message || 'Provider submission failed' }); }
      catch (dbError) { console.error('[StoryForge] Could not finish failed attempt:', dbError.message); }
      const queueFull = error.status === 503 && /queue\s+is\s+full/i.test(error.message);
      if (queueFull && retries < RETRY_DELAYS_MS.length) {
        const delay = RETRY_DELAYS_MS[retries];
        job.status = 'retry_wait';
        job.retryCount = retries + 1;
        job.retryAfterMs = delay;
        job.retryScheduledAt = now();
        job.retryPending = true;
        job.updatedAt = now();
        try {
          await persistJob(job, 'provider_queue_retry_scheduled', 'Agnes queue was full; retry scheduled', { attemptNumber, delayMs: delay });
        } catch (dbError) {
          job.status = 'failed';
          job.error = 'The provider queue was full and the retry could not be recorded in PostgreSQL.';
          job.updatedAt = now();
          console.error('[StoryForge] Could not persist retry schedule:', dbError.message);
          return;
        }
        retries += 1;
        await sleep(delay);
        continue;
      }
      job.status = 'failed';
      job.error = queueFull
        ? 'The video provider queue is still full after automatic retries. Please try again later.'
        : error.message;
      job.providerData = error.providerData || null;
      job.updatedAt = now();
      try { await persistJob(job, 'generation_failed', job.error, { attemptNumber }); }
      catch (dbError) { console.error('[StoryForge] Could not persist generation failure:', dbError.message); }
      return;
    }

    job.videoId = videoId;
    job.providerJobId = videoId;
    job.status = 'processing';
    job.providerData = data;
    job.error = null;
    job.updatedAt = now();
    if (postgresRuntime) {
      try {
        await finishPersistedAttempt(job, attemptNumber, { status: 'submitted', providerJobId: videoId });
        await persistJob(job, 'provider_submitted', 'Agnes accepted the generation request', { attemptNumber, providerJobId: videoId });
      } catch (dbError) {
        // Do not submit a duplicate: the provider has already accepted this job.
        console.error('[StoryForge] Agnes accepted the job, but the provider ID could not be fully persisted:', dbError.message);
        job.persistenceWarning = 'The provider accepted this job, but its latest status could not be fully saved.';
      }
    }
    return;
  }
}

function startJob(job) {
  jobs.set(job.jobId, job);
  submitWithQueueRetries(job).catch(async error => {
    job.status = 'failed';
    job.error = error.message || 'Unexpected backend error.';
    job.updatedAt = now();
    try { await persistJob(job, 'generation_failed', job.error); }
    catch (dbError) { console.error('[StoryForge] Failed to persist unexpected generation error:', dbError.message); }
  });
}

function safeJob(job) {
  return {
    jobId: job.jobId,
    status: job.status,
    error: job.error,
    retryCount: job.retryCount,
    retryAfterMs: job.retryPending && job.retryScheduledAt
      ? Math.max(0, (Number(job.retryAfterMs) || 0) - (now() - job.retryScheduledAt))
      : job.retryAfterMs,
    model: job.model,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    videoId: job.videoId,
    videoUrl: job.videoUrl,
    progress: job.progress,
    statusChecks: job.statusChecks,
    monitoringLimitReached: job.monitoringLimitReached,
    versionId: job.versionId,
    videoKey: job.videoKey,
    persistenceWarning: job.persistenceWarning || undefined
  };
}

function ensureVideo(videoKey, initialUrl = null) {
  let record = reviews.get(videoKey);
  if (!record) {
    record = { videoKey, createdAt: now(), updatedAt: now(), videoUrl: initialUrl, feedback: [], versions: [], approvedVersionId: null };
    reviews.set(videoKey, record);
    const first = {
      versionId: id('ver'), videoKey, versionNumber: 1, parentVersionId: null,
      jobId: null, videoUrl: initialUrl, prompt: null, notes: 'Original video',
      changedScenes: [], status: initialUrl ? 'available' : 'created', approved: false, createdAt: now()
    };
    versions.set(videoKey, [first]);
    record.versions.push(first.versionId);
  } else if (initialUrl && !record.videoUrl) {
    record.videoUrl = initialUrl;
    record.updatedAt = now();
  }
  return record;
}
function getVersionList(videoKey) { return versions.get(videoKey) || []; }
function latestVersion(videoKey) { const list = getVersionList(videoKey); return list[list.length - 1] || null; }
function makeVersion(videoKey, data = {}) {
  const list = getVersionList(videoKey);
  const parent = data.parentVersionId
    ? list.find(version => version.versionId === data.parentVersionId)
    : latestVersion(videoKey);
  const version = {
    versionId: id('ver'), videoKey, versionNumber: list.length + 1,
    parentVersionId: parent?.versionId || null, jobId: data.jobId || null,
    videoUrl: data.videoUrl || null, prompt: data.prompt || null,
    notes: data.notes || '', changedScenes: Array.isArray(data.changedScenes) ? data.changedScenes : [],
    status: data.status || 'generating', approved: false, createdAt: now()
  };
  list.push(version);
  versions.set(videoKey, list);
  const record = ensureVideo(videoKey);
  record.versions.push(version.versionId);
  record.updatedAt = now();
  return version;
}
function attachJobToVersion(job, version) {
  if (!version) return;
  job.videoKey = version.videoKey;
  job.versionId = version.versionId;
  version.jobId = job.jobId;
}

async function createJob({ prompt, seconds = 8, aspectRatio = '16:9', videoKey = null, version = null }) {
  const timestamp = now();
  const job = {
    jobId: id('sf'), model: MODEL, prompt, seconds, aspectRatio,
    status: 'queued', retryCount: 0, attempts: 0, maxAttempts: MAX_JOB_ATTEMPTS,
    retryPending: false, retryAfterMs: 0, retryScheduledAt: null,
    provider: JOB_PROVIDER, createdAt: timestamp, updatedAt: timestamp,
    statusChecks: 0, monitoringLimitReached: false
  };
  if (version) attachJobToVersion(job, version);
  job.videoKey = videoKey || job.videoKey || null;
  job.settings = jobSettings(job);
  if (postgresRuntime) {
    await postgresRuntime.createPersistedJob(job, { provider: JOB_PROVIDER, maxAttempts: MAX_JOB_ATTEMPTS, settings: job.settings });
    if (version) attachJobToVersion(job, version);
    job.videoKey = videoKey || job.videoKey || job.jobId;
    job.settings = jobSettings(job);
  } else {
    job.videoKey = videoKey || job.videoKey || job.jobId;
    if (version) attachJobToVersion(job, version);
  }
  jobs.set(job.jobId, job);
  return job;
}

function restoreVideoForJob(job) {
  const key = job.videoKey || job.jobId;
  job.videoKey = key;
  const record = ensureVideo(key, job.videoUrl || null);
  const list = getVersionList(key);
  let version = job.versionId ? list.find(item => item.versionId === job.versionId) : null;
  if (!version) {
    version = list[0] || {
      versionId: job.versionId || id('ver'), videoKey: key, versionNumber: 1,
      parentVersionId: null, jobId: job.jobId, videoUrl: job.videoUrl || null,
      prompt: job.prompt, notes: 'Recovered from persisted generation job',
      changedScenes: [], status: job.status === 'completed' ? 'available' : job.status,
      approved: false, createdAt: job.createdAt
    };
    version.versionId = job.versionId || version.versionId;
    version.jobId = job.jobId;
    version.prompt = version.prompt || job.prompt;
    version.videoUrl = job.videoUrl || version.videoUrl || null;
    if (job.status === 'completed' && version.videoUrl) version.status = 'available';
    if (job.status === 'failed') version.status = 'failed';
    versions.set(key, [version]);
    record.versions = [version.versionId];
  }
  job.versionId = version.versionId;
  return version;
}

async function loadPersistedJob(jobId) {
  if (!postgresRuntime || typeof jobId !== 'string' || !UUID_PATTERN.test(jobId)) return null;
  const row = await postgresRuntime.getJob(jobId);
  if (!row) return null;
  const job = recoverPersistedJob(row, { model: MODEL });
  job.provider = JOB_PROVIDER;
  job.maxAttempts = Number.isInteger(row.max_attempts) ? row.max_attempts : MAX_JOB_ATTEMPTS;
  job.settings = row.settings || {};
  jobs.set(job.jobId, job);
  restoreVideoForJob(job);
  if (job.status === 'failed' && /^(This job was interrupted|This job was not fully initialized)/.test(String(job.error || ''))) {
    try { await persistJob(job, 'job_recovered_as_interrupted', job.error); }
    catch (error) { console.error('[StoryForge] Could not persist interrupted-job recovery:', error.message); }
  }
  if (job.status === 'queued' && job.attempts === 0 && job.settings.initializedForSubmission === true) startJob(job);
  else if (job.status === 'retry_wait' && job.retryPending === true) startJob(job);
  return job;
}

app.post('/api/polo/plan', async (req, res) => {
  const story = String(req.body?.story || '').trim();
  if (!story) return res.status(400).json({ error: 'Please provide a story to send to POLO.' });
  if (story.length > 12000) return res.status(413).json({ error: 'Story is too long. Keep it under 12,000 characters.' });

  try {
    const plan = await requestPolo({
      story,
      genres: Array.isArray(req.body?.genres) ? req.body.genres : [],
      visualStyle: req.body?.visualStyle,
      characterMode: req.body?.characterMode,
      duration: req.body?.duration,
      audio: req.body?.audio
    });
    return res.json({
      ok: true,
      poloConfigured: poloConfigured(),
      plan
    });
  } catch (error) {
    console.error('[StoryForge] POLO adapter error:', error.message);
    return res.status(502).json({
      ok: false,
      poloConfigured: poloConfigured(),
      error: error.message || 'POLO planning failed.'
    });
  }
});

app.post('/api/storyforge', (req, res) => {
  const action = String(req.body?.action || '').toLowerCase();
  if (action === 'health') return res.json({ ok: true, status: 'ready', mode: 'local-planner', aiConnected: false, source: 'local-backend' });
  if (action === 'analyze') {
    const story = String(req.body?.story || '').trim();
    if (!story) return res.status(400).json({ error: 'Please provide a story to analyze.' });
    const scenes = splitStoryIntoScenes(story);
    const summary = story.replace(/\r/g, '').split(/(?<=[.!?])\s+|\n+/).map(part => part.trim()).filter(Boolean).slice(0, 4).join(' ');
    return res.json({
      ok: true, source: 'local-backend', mode: 'heuristic', aiConnected: false, summary, scenes,
      reply: `The bundled backend created ${scenes.length} editable scene cards using a local heuristic planner. This is not AI analysis; please review and edit the scenes.`
    });
  }
  if (action === 'chat') {
    const message = String(req.body?.message || '').trim();
    if (!message) return res.status(400).json({ error: 'Please provide a message.' });
    return res.json({
      ok: true, source: 'local-backend', mode: 'local-assistant', aiConnected: false,
      reply: 'Your note was received by the StoryForge backend. This bundled endpoint is a local helper, not a live AI model. Use the scene editor for precise changes, or connect a real AI service separately.'
    });
  }
  return res.status(400).json({ error: 'Unsupported action. Use health, analyze, or chat.' });
});

app.get('/api/health', async (_req, res) => {
  let database = { configured: DATABASE_CONFIGURED, connected: false, status: 'not_configured' };
  if (postgresRuntime) {
    const check = await postgresRuntime.health();
    database = { configured: true, connected: check.ok, status: check.status };
  }
  const databaseReady = !postgresRuntime || database.connected;
  return res.status(databaseReady ? 200 : 503).json({
    ok: databaseReady,
    error: databaseReady ? undefined : 'PostgreSQL is configured but currently unavailable.',
    providerConfigured: providerReady(), model: MODEL,
    mode: providerReady() ? 'provider' : 'setup-required',
    monitoringMaxChecks: MAX_PROVIDER_STATUS_CHECKS,
    database,
    persistence: postgresRuntime ? 'postgresql' : 'in_memory_development'
  });
});

app.post('/api/generate', async (req, res) => {
  const timestamp = now();
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const recent = (generationRequests.get(ip) || []).filter(time => timestamp - time < GENERATION_WINDOW_MS);
  if (recent.length >= GENERATION_LIMIT) {
    generationRequests.set(ip, recent);
    return res.status(429).json({ error: 'Generation limit reached for this hour. Please wait before trying again.' });
  }
  if (!providerReady()) return res.status(503).json({ error: 'Video API is not configured. Add AGNES_API_KEY to the server environment.' });
  if (postgresRuntime) {
    const health = await postgresRuntime.health();
    if (!health.ok) return res.status(503).json({ error: 'StoryForge PostgreSQL is unavailable. No video request was submitted; please retry when the database is healthy.' });
  }
  const prompt = String(req.body?.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: 'Please enter a story or scene prompt.' });
  if (prompt.length > 12000) return res.status(413).json({ error: 'Prompt is too long. Keep it under 12,000 characters.' });
  const requestedSeconds = Number(req.body?.seconds);
  const seconds = [4, 8, 12].includes(requestedSeconds) ? requestedSeconds : 8;
  const aspectRatio = ['16:9', '9:16', '1:1'].includes(req.body?.aspect_ratio) ? req.body.aspect_ratio : '16:9';
  try {
    const job = await createJob({ prompt, seconds, aspectRatio });
    ensureVideo(job.jobId);
    const originalVersion = getVersionList(job.jobId)[0];
    originalVersion.jobId = job.jobId;
    originalVersion.prompt = prompt;
    originalVersion.status = 'generating';
    job.videoKey = job.jobId;
    job.versionId = originalVersion.versionId;
    job.initializedForSubmission = true;
    if (postgresRuntime) {
      try {
        await persistJob(job, 'job_version_created', 'Original video version registered', { versionId: job.versionId });
      } catch {
        jobs.delete(job.jobId);
        return res.status(503).json({ error: 'The job was created, but its version metadata could not be saved. No provider request was started. Please retry.' });
      }
    }
    startJob(job);
    recent.push(timestamp);
    generationRequests.set(ip, recent);
    return res.json({ jobId: job.jobId, videoKey: job.jobId, versionId: originalVersion.versionId, status: job.status, model: MODEL });
  } catch (error) {
    console.error('[StoryForge] Could not create persisted generation job:', error.message);
    return res.status(503).json({
      error: postgresRuntime
        ? 'StoryForge could not save this generation job to PostgreSQL. No video request was submitted. Please try again.'
        : 'StoryForge could not create the generation job. Please try again.'
    });
  }
});

app.get('/api/jobs/:jobId', async (req, res) => {
  let job = jobs.get(req.params.jobId);
  if (!job && postgresRuntime) {
    try { job = await loadPersistedJob(req.params.jobId); }
    catch (error) {
      console.error('[StoryForge] Persisted job lookup failed:', error.message);
      return res.status(503).json({ error: 'The job could not be loaded from PostgreSQL. Please retry shortly.' });
    }
  }
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  if (!job.videoId || ['queued', 'submitting', 'retrying', 'retry_wait', 'failed', 'cancelled'].includes(job.status)) return res.json(safeJob(job));
  if (job.status === 'completed') return res.json(safeJob(job));
  if (job.statusCheckPromise) {
    try { await job.statusCheckPromise; } catch {}
    return res.json(safeJob(job));
  }
  job.statusChecks = (job.statusChecks || 0) + 1;
  job.statusCheckPromise = (async () => {
    const params = new URLSearchParams({ video_id: job.videoId, model_name: job.model });
    const data = await apiFetch(`${BASE}/agnesapi?${params}`);
    const providerStatus = String(data.status || '').toLowerCase();
    const candidateUrl = data.url || data.video_url || data.output?.url || data.result?.url;
    if (['completed', 'complete', 'success', 'succeeded', 'done'].includes(providerStatus)) {
      if (isSafeHttpUrl(candidateUrl)) {
        job.status = 'completed';
        job.videoUrl = candidateUrl;
        job.completedAt = now();
        job.providerData = data;
        if (job.versionId && job.videoKey) {
          const version = getVersionList(job.videoKey).find(item => item.versionId === job.versionId);
          if (version) { version.videoUrl = candidateUrl; version.status = 'available'; }
          const record = ensureVideo(job.videoKey, candidateUrl);
          record.videoUrl = candidateUrl;
          record.updatedAt = now();
        }
        if (postgresRuntime) await finishPersistedAttempt(job, job.attempts || 1, { status: 'completed', providerJobId: job.videoId });
      } else {
        job.status = 'processing';
        job.providerData = data;
        job.error = 'The provider reported completion without a valid HTTP(S) video URL.';
      }
    } else if (['failed', 'error', 'cancelled'].includes(providerStatus)) {
      job.status = providerStatus === 'cancelled' ? 'cancelled' : 'failed';
      job.error = data.error || data.message || 'Video generation failed';
      job.providerData = data;
      if (job.versionId && job.videoKey) {
        const version = getVersionList(job.videoKey).find(item => item.versionId === job.versionId);
        if (version) version.status = 'failed';
      }
      if (postgresRuntime) await finishPersistedAttempt(job, job.attempts || 1, { status: job.status, providerJobId: job.videoId, errorMessage: job.error });
    } else {
      job.status = 'processing';
      job.progress = Number(data.progress) || 0;
      job.providerData = data;
    }
    job.updatedAt = now();
    if (postgresRuntime) {
      await persistJob(
        job,
        job.status === 'completed' ? 'generation_completed' : job.status === 'failed' || job.status === 'cancelled' ? 'generation_failed' : 'provider_status_updated',
        job.error || null,
        { providerStatus, progress: job.progress || null }
      );
    }
  })();
  try { await job.statusCheckPromise; res.json(safeJob(job)); }
  catch (error) { res.status(502).json({ error: 'Video provider status could not be checked. Please retry.', jobId: job.jobId, status: job.status }); }
  finally { job.statusCheckPromise = null; }
});

app.get('/api/videos/:videoKey/review', (req, res) => {
  const key = req.params.videoKey;
  const record = ensureVideo(key);
  res.json({ videoKey: key, videoUrl: record.videoUrl, feedback: record.feedback, versions: getVersionList(key), approvedVersionId: record.approvedVersionId, updatedAt: record.updatedAt });
});
app.post('/api/videos/:videoKey/feedback', (req, res) => {
  const key = req.params.videoKey;
  const text = String(req.body?.text || req.body?.feedback || '').trim();
  if (!text) return res.status(400).json({ error: 'Feedback text is required.' });
  const record = ensureVideo(key, isSafeHttpUrl(req.body?.videoUrl) ? req.body.videoUrl : null);
  const feedback = {
    feedbackId: id('fb'), videoKey: key,
    scope: req.body?.sceneId ? 'scene' : 'video',
    sceneId: req.body?.sceneId ? String(req.body.sceneId) : null,
    category: String(req.body?.category || 'general').slice(0, 80),
    text: text.slice(0, 4000), createdAt: now(), status: 'submitted'
  };
  feedbackItems.set(feedback.feedbackId, feedback);
  record.feedback.push(feedback);
  record.updatedAt = now();
  res.status(201).json(feedback);
});
app.post('/api/videos/:videoKey/analyze-feedback', (req, res) => {
  const key = req.params.videoKey;
  const record = ensureVideo(key);
  const requestedIds = Array.isArray(req.body?.feedbackIds) ? req.body.feedbackIds : record.feedback.map(item => item.feedbackId);
  const selected = record.feedback.filter(item => requestedIds.includes(item.feedbackId));
  if (!selected.length) return res.status(400).json({ error: 'No saved feedback selected to analyze.' });
  const plan = {
    planId: id('plan'), videoKey: key, createdAt: now(), status: 'awaiting_confirmation',
    items: selected.map((item, index) => ({
      itemId: `item_${index + 1}`, feedbackId: item.feedbackId, scope: item.scope,
      sceneId: item.sceneId, category: item.category, instruction: item.text,
      action: item.sceneId ? 'Revise the specified scene using the feedback.' : 'Apply this feedback across the video where relevant.'
    })),
    note: 'This plan is assembled from saved feedback using local rules. It has not been reviewed by an AI model.'
  };
  revisionPlans.set(plan.planId, plan);
  res.json(plan);
});
app.post('/api/videos/:videoKey/revisions', async (req, res) => {
  if (!providerReady()) return res.status(503).json({ error: 'Video API is not configured. Add AGNES_API_KEY to the server environment.' });
  const key = req.params.videoKey;
  const planId = String(req.body?.planId || '');
  const plan = revisionPlans.get(planId);
  if (!plan || plan.videoKey !== key) return res.status(404).json({ error: 'Revision plan not found for this video.' });
  if (req.body?.confirm !== true) return res.status(400).json({ error: 'Set confirm=true to start the revision generation.' });
  const parentVersionId = req.body?.parentVersionId || latestVersion(key)?.versionId || null;
  const parent = getVersionList(key).find(version => version.versionId === parentVersionId) || latestVersion(key);
  const feedbackText = plan.items.map(item => `${item.sceneId ? `Scene ${item.sceneId}: ` : ''}${item.instruction}`).join('\n');
  const originalPrompt = parent?.prompt || String(req.body?.originalPrompt || 'Create the requested video.');
  const revisionPrompt = `${originalPrompt}\n\nREVISION REQUESTS (apply these changes while preserving the rest of the story, style, and continuity):\n${feedbackText}`;
  const seconds = Math.max(4, Math.min(12, Number(req.body?.seconds) || 8));
  const aspectRatio = ['16:9', '9:16', '1:1'].includes(req.body?.aspect_ratio) ? req.body.aspect_ratio : '16:9';
  const version = makeVersion(key, {
    parentVersionId: parent?.versionId, prompt: revisionPrompt,
    notes: `Revision from feedback plan ${planId}`,
    changedScenes: plan.items.map(item => item.sceneId).filter(Boolean)
  });
  try {
    const job = await createJob({ prompt: revisionPrompt, seconds, aspectRatio, videoKey: key, version });
    job.initializedForSubmission = true;
    await persistJob(job, 'revision_job_initialized', 'Revision generation job initialized', { versionId: version.versionId, planId });
    startJob(job);
    plan.status = 'applied';
    plan.appliedAt = now();
    plan.createdVersionId = version.versionId;
    return res.status(202).json({ jobId: job.jobId, status: job.status, version, plan });
  } catch (error) {
    console.error('[StoryForge] Could not persist revision job:', error.message);
    return res.status(503).json({ error: 'The revision could not be saved to PostgreSQL, so Agnes was not called. Please retry.' });
  }
});
app.get('/api/videos/:videoKey/versions', (req, res) => res.json({ videoKey: req.params.videoKey, versions: getVersionList(req.params.videoKey) }));
app.get('/api/videos/:videoKey/versions/:versionId', (req, res) => {
  const version = getVersionList(req.params.videoKey).find(item => item.versionId === req.params.versionId);
  if (!version) return res.status(404).json({ error: 'Version not found.' });
  return res.json(version);
});
app.post('/api/videos/:videoKey/versions/:versionId/restore', (req, res) => {
  const key = req.params.videoKey;
  const source = getVersionList(key).find(item => item.versionId === req.params.versionId);
  if (!source) return res.status(404).json({ error: 'Version not found.' });
  const record = ensureVideo(key, source.videoUrl);
  record.activeVersionId = source.versionId;
  record.videoUrl = source.videoUrl || record.videoUrl;
  record.updatedAt = now();
  res.json({ restored: true, videoKey: key, activeVersionId: source.versionId, videoUrl: source.videoUrl, note: 'Restored by setting the active version pointer; original version history is preserved.' });
});
app.post('/api/videos/:videoKey/compare', (req, res) => {
  const key = req.params.videoKey;
  const list = getVersionList(key);
  const a = list.find(item => item.versionId === req.body?.versionA);
  const b = list.find(item => item.versionId === req.body?.versionB);
  if (!a || !b) return res.status(404).json({ error: 'Both version IDs must exist for this video.' });
  res.json({
    videoKey: key, versionA: a, versionB: b,
    comparison: {
      versionNumbers: [a.versionNumber, b.versionNumber], notes: [a.notes, b.notes],
      changedScenes: [...new Set([...a.changedScenes, ...b.changedScenes])],
      promptsDiffer: a.prompt !== b.prompt, urlsDiffer: a.videoUrl !== b.videoUrl
    },
    note: 'Metadata comparison only; this endpoint does not inspect video frames or audio.'
  });
});
app.post('/api/videos/:videoKey/approve', (req, res) => {
  const key = req.params.videoKey;
  const requestedVersionId = String(req.body?.versionId || latestVersion(key)?.versionId || '');
  const version = getVersionList(key).find(item => item.versionId === requestedVersionId);
  if (!version) return res.status(404).json({ error: 'Version not found.' });
  if (version.status !== 'available' || !version.videoUrl) return res.status(409).json({ error: 'Only a completed video version can be approved.' });
  const record = ensureVideo(key, version.videoUrl);
  for (const item of getVersionList(key)) item.approved = false;
  version.approved = true;
  record.approvedVersionId = requestedVersionId;
  record.updatedAt = now();
  videoApprovals.set(key, { versionId: requestedVersionId, approvedAt: now() });
  res.json({ approved: true, videoKey: key, versionId: requestedVersionId, approvedAt: videoApprovals.get(key).approvedAt });
});

async function recoverPendingJobs() {
  if (!postgresRuntime) return;
  try {
    const rows = await postgresRuntime.listRecoverableJobs(100);
    for (const row of rows) {
      if (!row || !row.id || jobs.has(row.id)) continue;
      const job = recoverPersistedJob(row, { model: MODEL });
      job.provider = JOB_PROVIDER;
      job.maxAttempts = Number.isInteger(row.max_attempts) ? row.max_attempts : MAX_JOB_ATTEMPTS;
      job.settings = row.settings || {};
      jobs.set(job.jobId, job);
      restoreVideoForJob(job);
      if (job.status === 'queued' && job.attempts === 0 && job.settings.initializedForSubmission === true) startJob(job);
      else if (job.status === 'retry_wait' && job.retryPending === true) startJob(job);
      else if (job.status === 'failed' && /^(This job was interrupted|This job was not fully initialized)/.test(String(job.error || ''))) {
        try { await persistJob(job, 'job_recovered_as_interrupted', job.error); }
        catch (error) { console.error('[StoryForge] Could not persist interrupted-job recovery:', error.message); }
      }
    }
    console.log(`[StoryForge] Recovered ${rows.length} persisted job record(s) from PostgreSQL.`);
  } catch (error) {
    console.error('[StoryForge] PostgreSQL job recovery is unavailable:', error.message);
  }
}

const PORT = Number(process.env.PORT) || 3000;
let httpServer = null;
if (require.main === module) {
  httpServer = app.listen(PORT, async () => {
    console.log(`StoryForge running on port ${PORT}`);
    if (postgresRuntime) {
      const check = await postgresRuntime.health();
      if (check.ok) {
        console.log('[StoryForge] PostgreSQL connected; persistent job storage enabled.');
        await recoverPendingJobs();
      } else {
        console.error('[StoryForge] PostgreSQL is configured but unavailable. Generation requests will not be submitted until persistence works.');
      }
    } else {
      console.warn('[StoryForge] DATABASE_URL is not configured; using in-memory job storage for local development.');
    }
  });
  const shutdown = signal => {
    console.log(`[StoryForge] ${signal} received; shutting down.`);
    if (!httpServer) return process.exit(0);
    httpServer.close(async () => {
      try { if (postgresRuntime) await postgresRuntime.close(); }
      catch (error) { console.error('[StoryForge] PostgreSQL pool shutdown error:', error.message); }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

module.exports = {
  app, jobs, reviews, versions, revisionPlans, postgresRuntime,
  persistJob, loadPersistedJob, recoverPendingJobs
};
