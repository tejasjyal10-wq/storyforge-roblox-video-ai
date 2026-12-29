'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const MARKER = 'STORYFORGE_SERVER_GENERATION_ENGINE_V6';

function replaceOnce(source, search, replacement, label) {
  const first = source.indexOf(search);
  if (first < 0) throw new Error(`Server Engine v6 could not find ${label}. No files were changed.`);
  if (source.indexOf(search, first + search.length) >= 0) {
    throw new Error(`Server Engine v6 found duplicate ${label}. No files were changed.`);
  }
  return source.slice(0, first) + replacement + source.slice(first + search.length);
}

function replaceBetween(source, start, end, replacement, label) {
  const startIndex = source.indexOf(start);
  if (startIndex < 0) throw new Error(`Server Engine v6 could not find the start of ${label}. No files were changed.`);
  const endIndex = source.indexOf(end, startIndex + start.length);
  if (endIndex < 0) throw new Error(`Server Engine v6 could not find the end of ${label}. No files were changed.`);
  if (source.indexOf(start, startIndex + start.length) >= 0) {
    throw new Error(`Server Engine v6 found duplicate starts for ${label}. No files were changed.`);
  }
  return source.slice(0, startIndex) + replacement + '\n\n' + source.slice(endIndex);
}

const RUNTIME_HELPERS = String.raw`
// STORYFORGE_SERVER_GENERATION_ENGINE_V6: durable retry scheduling and server-side provider monitoring.
const PROVIDER_POLL_INTERVALS_MS = [15000, 20000, 30000, 45000, 60000];
const MIN_PROVIDER_STATUS_CHECK_INTERVAL_MS = 8000;
const RETRY_PERSISTENCE_RETRY_MS = 15000;
const retryTimers = new Map();
const providerPollTimers = new Map();
const submissionPromises = new Map();

function isTerminalJobStatus(status) {
  return ['completed', 'failed', 'cancelled'].includes(String(status || '').toLowerCase());
}

function clearJobTimer(timerMap, jobId) {
  const timer = timerMap.get(jobId);
  if (timer) clearTimeout(timer);
  timerMap.delete(jobId);
}

function setJobStage(job, stage) {
  job.stage = stage;
  job.stageUpdatedAt = now();
}

function restoreJobRuntimeState(job) {
  const settings = job.settings && typeof job.settings === 'object' ? job.settings : {};
  job.stage = settings.stage || (job.videoId ? 'rendering' : job.status === 'retry_wait' ? 'provider_queue' : job.status);
  job.stageUpdatedAt = Number.isFinite(settings.stageUpdatedAt) ? settings.stageUpdatedAt : job.updatedAt;
  job.firstSubmissionAt = Number.isFinite(settings.firstSubmissionAt) ? settings.firstSubmissionAt : null;
  job.submittedAt = Number.isFinite(settings.submittedAt) ? settings.submittedAt : null;
  job.pollAttempt = Number.isInteger(settings.pollAttempt) && settings.pollAttempt >= 0 ? settings.pollAttempt : 0;
  job.retryTotalWaitMs = Number.isFinite(settings.retryTotalWaitMs) ? Math.max(0, settings.retryTotalWaitMs) : 0;
  job.lastProviderStatus = typeof settings.lastProviderStatus === 'string' ? settings.lastProviderStatus : null;
  job.lastStatusCheckAt = Number.isFinite(settings.lastStatusCheckAt) ? settings.lastStatusCheckAt : null;
  job.statusPollFailures = Number.isInteger(settings.statusPollFailures) ? Math.max(0, settings.statusPollFailures) : 0;
  return job;
}

function remainingRetryMs(job) {
  if (!job.retryPending || !job.retryScheduledAt) return Math.max(0, Number(job.retryAfterMs) || 0);
  return Math.max(0, (Number(job.retryAfterMs) || 0) - Math.max(0, now() - job.retryScheduledAt));
}

function scheduleRetryTimer(job) {
  if (!job || !job.jobId || !job.retryPending || job.videoId || isTerminalJobStatus(job.status)) return;
  clearJobTimer(retryTimers, job.jobId);
  const remaining = remainingRetryMs(job);
  job.nextRetryAt = now() + remaining;
  const timer = setTimeout(async () => {
    retryTimers.delete(job.jobId);
    if (!job.retryPending || job.videoId || isTerminalJobStatus(job.status)) return;
    const waited = job.retryScheduledAt ? Math.max(0, now() - job.retryScheduledAt) : remaining;
    job.retryTotalWaitMs = (Number(job.retryTotalWaitMs) || 0) + waited;
    job.retryPending = false;
    job.retryAfterMs = 0;
    job.retryScheduledAt = null;
    job.nextRetryAt = null;
    job.status = 'queued';
    setJobStage(job, 'queued');
    job.updatedAt = now();
    try {
      await persistJob(job, 'provider_retry_started', 'Scheduled provider retry is starting.', { attemptNumber: (job.attempts || 0) + 1 });
    } catch (error) {
      job.retryPending = true;
      job.retryAfterMs = RETRY_PERSISTENCE_RETRY_MS;
      job.retryScheduledAt = now();
      job.status = 'retry_wait';
      setJobStage(job, 'provider_queue');
      console.error('[StoryForge] Could not persist retry release; retry rescheduled:', error.message);
      scheduleRetryTimer(job);
      return;
    }
    startJob(job);
  }, remaining);
  timer.unref?.();
  retryTimers.set(job.jobId, timer);
}

function nextProviderPollDelay(job) {
  const index = Math.min(PROVIDER_POLL_INTERVALS_MS.length - 1, Math.max(0, Number(job.pollAttempt) || 0));
  return PROVIDER_POLL_INTERVALS_MS[index];
}

function scheduleProviderPoll(job, delayMs) {
  if (!job || !job.jobId || !job.videoId || isTerminalJobStatus(job.status)) {
    if (job?.jobId) clearJobTimer(providerPollTimers, job.jobId);
    return;
  }
  clearJobTimer(providerPollTimers, job.jobId);
  const delay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : nextProviderPollDelay(job);
  const timer = setTimeout(async () => {
    providerPollTimers.delete(job.jobId);
    if (!job.videoId || isTerminalJobStatus(job.status)) return;
    try {
      await refreshProviderStatus(job);
    } catch (error) {
      job.statusPollFailures = (Number(job.statusPollFailures) || 0) + 1;
      job.lastStatusCheckError = String(error?.message || error).slice(0, 500);
      console.warn('[StoryForge] Background status check failed for ' + job.jobId + '; monitoring will retry:', job.lastStatusCheckError);
    }
    if (job.videoId && !isTerminalJobStatus(job.status)) {
      job.pollAttempt = (Number(job.pollAttempt) || 0) + 1;
      scheduleProviderPoll(job);
    }
  }, delay);
  timer.unref?.();
  providerPollTimers.set(job.jobId, timer);
}

async function refreshProviderStatus(job) {
  if (!job?.videoId || isTerminalJobStatus(job.status)) return job;
  if (job.statusCheckPromise) return job.statusCheckPromise;
  if (job.lastStatusCheckAt && now() - job.lastStatusCheckAt < MIN_PROVIDER_STATUS_CHECK_INTERVAL_MS) return job;

  const pending = (async () => {
    job.statusChecks = (Number(job.statusChecks) || 0) + 1;
    job.lastStatusCheckAt = now();
    const params = new URLSearchParams({ video_id: job.videoId, model_name: job.model });
    const data = await apiFetch(BASE + '/agnesapi?' + params);
    const providerStatus = String(data.status || '').toLowerCase();
    const candidateUrl = data.url || data.video_url || data.output?.url || data.result?.url;
    job.lastProviderStatus = providerStatus || 'unknown';
    job.statusPollFailures = 0;
    job.lastStatusCheckError = null;

    if (['completed', 'complete', 'success', 'succeeded', 'done'].includes(providerStatus)) {
      if (isSafeHttpUrl(candidateUrl)) {
        job.status = 'completed';
        job.videoUrl = candidateUrl;
        job.completedAt = now();
        job.error = null;
        setJobStage(job, 'completed');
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
        setJobStage(job, 'rendering');
        job.providerData = data;
        job.error = 'The provider reported completion without a valid HTTP(S) video URL.';
      }
    } else if (['failed', 'error', 'cancelled'].includes(providerStatus)) {
      job.status = providerStatus === 'cancelled' ? 'cancelled' : 'failed';
      job.error = data.error || data.message || 'Video generation failed';
      setJobStage(job, job.status);
      job.providerData = data;
      if (job.versionId && job.videoKey) {
        const version = getVersionList(job.videoKey).find(item => item.versionId === job.versionId);
        if (version) version.status = 'failed';
      }
      if (postgresRuntime) await finishPersistedAttempt(job, job.attempts || 1, { status: job.status, providerJobId: job.videoId, errorMessage: job.error });
    } else {
      job.status = 'processing';
      setJobStage(job, 'rendering');
      job.progress = Number(data.progress) || 0;
      job.providerData = data;
      job.error = null;
    }

    job.updatedAt = now();
    if (postgresRuntime) {
      await persistJob(
        job,
        job.status === 'completed' ? 'generation_completed' : job.status === 'failed' || job.status === 'cancelled' ? 'generation_failed' : 'provider_status_updated',
        job.error || null,
        { providerStatus, progress: job.progress || null, statusCheckAt: job.lastStatusCheckAt }
      );
    }
    if (isTerminalJobStatus(job.status)) clearJobTimer(providerPollTimers, job.jobId);
    return job;
  })();
  job.statusCheckPromise = pending;
  try {
    return await pending;
  } finally {
    if (job.statusCheckPromise === pending) job.statusCheckPromise = null;
  }
}
`;

function patchServer(source) {
  if (source.includes(MARKER)) return source;
  if (!source.includes("const RETRY_DELAYS_MS = [30000, 60000, 120000, 240000, 300000, 300000, 300000];")) {
    throw new Error('Server Engine v6 found an unsupported queue-retry policy. No files were changed.');
  }

  let result = replaceOnce(
    source,
    'const GENERATION_LIMIT = 3;\nconst GENERATION_WINDOW_MS = 60 * 60 * 1000;',
    [
      '// The Studio supports up to 10 scene clips per story; retain a bounded hourly cap with room for retries.',
      "const configuredGenerationLimit = Number(process.env.STORYFORGE_GENERATION_LIMIT);",
      'const GENERATION_LIMIT = Number.isInteger(configuredGenerationLimit) && configuredGenerationLimit >= 1',
      '  ? Math.min(30, configuredGenerationLimit) : 12;',
      'const GENERATION_WINDOW_MS = 60 * 60 * 1000;'
    ].join('\n'),
    'multi-scene generation rate limit'
  );
  result = replaceOnce(
    result,
    'const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));\n// Backoff totals 22.5 minutes. The retry is limited to Agnes\' explicit 503 queue-full response.\nconst RETRY_DELAYS_MS = [30000, 60000, 120000, 240000, 300000, 300000, 300000];',
    "// Queue retry delays are persisted and scheduled without holding a submission loop open.\nconst RETRY_DELAYS_MS = [30000, 60000, 120000, 240000, 300000, 300000, 300000];",
    'blocking retry sleep removal'
  );
  result = replaceOnce(
    result,
    '    retryScheduledAt: Number.isFinite(job.retryScheduledAt) ? job.retryScheduledAt : null\n  };',
    [
      '    retryScheduledAt: Number.isFinite(job.retryScheduledAt) ? job.retryScheduledAt : null,',
      '    stage: job.stage || null,',
      '    stageUpdatedAt: Number.isFinite(job.stageUpdatedAt) ? job.stageUpdatedAt : null,',
      '    firstSubmissionAt: Number.isFinite(job.firstSubmissionAt) ? job.firstSubmissionAt : null,',
      '    submittedAt: Number.isFinite(job.submittedAt) ? job.submittedAt : null,',
      '    pollAttempt: Number.isInteger(job.pollAttempt) ? job.pollAttempt : 0,',
      '    retryTotalWaitMs: Number.isFinite(job.retryTotalWaitMs) ? job.retryTotalWaitMs : 0,',
      '    lastProviderStatus: typeof job.lastProviderStatus === \'string\' ? job.lastProviderStatus : null,',
      '    lastStatusCheckAt: Number.isFinite(job.lastStatusCheckAt) ? job.lastStatusCheckAt : null,',
      '    statusPollFailures: Number.isInteger(job.statusPollFailures) ? job.statusPollFailures : 0'
    ].join('\n') + '\n  };',
    'persisted runtime timing metadata'
  );

  result = replaceOnce(
    result,
    'async function submitWithQueueRetries(job) {',
    RUNTIME_HELPERS + '\nasync function submitWithQueueRetries(job) {',
    'generation scheduler and provider monitor insertion'
  );

  const submitStart = 'async function submitWithQueueRetries(job) {';
  const startJobStart = 'function startJob(job) {';
  const newSubmit = String.raw`async function submitWithQueueRetries(job) {
  if (job.videoId) {
    scheduleProviderPoll(job);
    return;
  }
  if (job.retryPending) {
    job.status = 'retry_wait';
    setJobStage(job, 'provider_queue');
    scheduleRetryTimer(job);
    return;
  }

  const attemptNumber = (Number.isInteger(job.attempts) ? job.attempts : 0) + 1;
  job.status = attemptNumber > 1 ? 'retrying' : 'submitting';
  job.retryCount = Math.max(0, attemptNumber - 1);
  job.retryPending = false;
  job.retryAfterMs = 0;
  job.retryScheduledAt = null;
  job.attempts = attemptNumber;
  job.startedAt = job.startedAt || now();
  job.firstSubmissionAt = job.firstSubmissionAt || now();
  setJobStage(job, 'submitting');
  job.updatedAt = now();

  if (postgresRuntime) {
    try {
      await postgresRuntime.startAttempt(job, attemptNumber, JOB_PROVIDER);
      await persistJob(job, 'submission_attempt_started', 'Agnes submission attempt started', { attemptNumber });
    } catch (error) {
      job.status = 'failed';
      job.error = 'The generation could not start because its attempt could not be recorded in PostgreSQL.';
      setJobStage(job, 'failed');
      job.updatedAt = now();
      console.error('[StoryForge] Could not persist attempt start:', error.message);
      try { await persistJob(job, 'persistence_failed', job.error, { attemptNumber }); } catch {}
      return;
    }
  }

  let data;
  let videoId;
  try {
    data = await apiFetch(BASE + '/v1/videos', {
      method: 'POST',
      body: JSON.stringify({ model: MODEL, prompt: job.prompt, mode: 'text', seconds: String(job.seconds), size: '720P', aspect_ratio: job.aspectRatio })
    });
    videoId = data.video_id || data.id;
    if (!videoId) throw new Error('Provider response did not include video_id.');
  } catch (error) {
    try { await finishPersistedAttempt(job, attemptNumber, { status: 'failed', errorMessage: error.message || 'Provider submission failed' }); }
    catch (dbError) { console.error('[StoryForge] Could not finish failed attempt:', dbError.message); }

    const queueFull = error.status === 503 && /queue\s+is\s+full/i.test(error.message);
    const retryIndex = attemptNumber - 1;
    if (queueFull && retryIndex < RETRY_DELAYS_MS.length && attemptNumber < (job.maxAttempts || MAX_JOB_ATTEMPTS)) {
      const delay = RETRY_DELAYS_MS[retryIndex];
      job.status = 'retry_wait';
      job.retryCount = attemptNumber;
      job.retryAfterMs = delay;
      job.retryScheduledAt = now();
      job.retryPending = true;
      setJobStage(job, 'provider_queue');
      job.updatedAt = now();
      try {
        await persistJob(job, 'provider_queue_retry_scheduled', 'Agnes queue was full; a durable retry was scheduled.', { attemptNumber, delayMs: delay, nextAttempt: attemptNumber + 1 });
      } catch (dbError) {
        job.status = 'failed';
        job.error = 'The provider queue was full, but StoryForge could not save the retry schedule in PostgreSQL. No additional request was submitted.';
        job.retryPending = false;
        setJobStage(job, 'failed');
        job.updatedAt = now();
        console.error('[StoryForge] Could not persist retry schedule:', dbError.message);
        return;
      }
      scheduleRetryTimer(job);
      return;
    }

    job.status = 'failed';
    job.error = queueFull
      ? 'The video provider queue remained full after the scheduled retries. Please try again later.'
      : error.message;
    job.providerData = error.providerData || null;
    setJobStage(job, 'failed');
    job.updatedAt = now();
    try { await persistJob(job, 'generation_failed', job.error, { attemptNumber }); }
    catch (dbError) { console.error('[StoryForge] Could not persist generation failure:', dbError.message); }
    return;
  }

  // Once Agnes returns a provider ID, never resubmit this job. Monitoring reconnects to this ID.
  job.videoId = videoId;
  job.providerJobId = videoId;
  job.status = 'processing';
  job.providerData = data;
  job.error = null;
  job.submittedAt = now();
  job.pollAttempt = 0;
  setJobStage(job, 'rendering');
  job.updatedAt = now();
  if (postgresRuntime) {
    try {
      await finishPersistedAttempt(job, attemptNumber, { status: 'submitted', providerJobId: videoId });
      await persistJob(job, 'provider_submitted', 'Agnes accepted the generation request', { attemptNumber, providerJobId: videoId, submittedAt: job.submittedAt });
    } catch (dbError) {
      console.error('[StoryForge] Agnes accepted the job, but its provider ID could not be fully persisted:', dbError.message);
      job.persistenceWarning = 'Agnes accepted this job, but StoryForge could not fully save the provider status. It will not submit a duplicate.';
    }
  }
  scheduleProviderPoll(job, PROVIDER_POLL_INTERVALS_MS[0]);
}`;
  result = replaceBetween(result, submitStart, startJobStart, newSubmit, 'single-attempt submission worker');

  const newStartJob = String.raw`function startJob(job) {
  jobs.set(job.jobId, job);
  if (isTerminalJobStatus(job.status)) return Promise.resolve(job);
  if (job.videoId) {
    scheduleProviderPoll(job);
    return Promise.resolve(job);
  }
  if (job.retryPending || job.status === 'retry_wait') {
    scheduleRetryTimer(job);
    return Promise.resolve(job);
  }
  const existing = submissionPromises.get(job.jobId);
  if (existing) return existing;

  const pending = submitWithQueueRetries(job).catch(async error => {
    // A provider ID means acceptance already happened; never convert that into a duplicate submission.
    if (job.videoId) {
      job.persistenceWarning = String(error?.message || error).slice(0, 500);
      scheduleProviderPoll(job);
      return job;
    }
    job.status = 'failed';
    job.error = error.message || 'Unexpected backend error.';
    setJobStage(job, 'failed');
    job.updatedAt = now();
    try { await persistJob(job, 'generation_failed', job.error); }
    catch (dbError) { console.error('[StoryForge] Failed to persist unexpected generation error:', dbError.message); }
    return job;
  }).finally(() => {
    if (submissionPromises.get(job.jobId) === pending) submissionPromises.delete(job.jobId);
  });
  submissionPromises.set(job.jobId, pending);
  return pending;
}`;
  result = replaceBetween(result, startJobStart, 'function safeJob(job) {', newStartJob, 'idempotent submission guard');

  const newSafeJob = String.raw`function safeJob(job) {
  const current = now();
  const created = Number(job.createdAt) || current;
  const submitted = Number(job.submittedAt) || 0;
  const completed = Number(job.completedAt) || 0;
  return {
    jobId: job.jobId,
    status: job.status,
    stage: job.stage || (job.videoId ? 'rendering' : job.status),
    error: job.error,
    retryCount: job.retryCount,
    retryAfterMs: job.retryPending ? remainingRetryMs(job) : job.retryAfterMs,
    nextRetryAt: job.retryPending && job.retryScheduledAt ? job.retryScheduledAt + (Number(job.retryAfterMs) || 0) : null,
    model: job.model,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    submittedAt: job.submittedAt || null,
    completedAt: job.completedAt || null,
    timing: {
      queueWaitMs: Math.max(0, (submitted || current) - created),
      providerRenderMs: submitted ? Math.max(0, (completed || current) - submitted) : null,
      totalMs: Math.max(0, (completed || current) - created),
      retryWaitMs: Math.max(0, Number(job.retryTotalWaitMs) || 0)
    },
    videoId: job.videoId,
    videoUrl: job.videoUrl,
    progress: job.progress,
    providerStatus: job.lastProviderStatus || null,
    lastStatusCheckAt: job.lastStatusCheckAt || null,
    statusPollFailures: job.statusPollFailures || 0,
    statusChecks: job.statusChecks,
    monitoringLimitReached: job.monitoringLimitReached,
    versionId: job.versionId,
    videoKey: job.videoKey,
    persistenceWarning: job.persistenceWarning || undefined
  };
}`;
  result = replaceBetween(result, 'function safeJob(job) {', 'function ensureVideo(', newSafeJob, 'job status and timing response');

  result = replaceOnce(
    result,
    "    status: 'queued', retryCount: 0, attempts: 0, maxAttempts: MAX_JOB_ATTEMPTS,",
    "    status: 'queued', stage: 'queued', retryCount: 0, attempts: 0, maxAttempts: MAX_JOB_ATTEMPTS,",
    'new-job initial stage'
  );

  result = replaceOnce(
    result,
    '  job.settings = row.settings || {};\n  jobs.set(job.jobId, job);',
    '  job.settings = row.settings || {};\n  restoreJobRuntimeState(job);\n  jobs.set(job.jobId, job);',
    'single-job runtime-state restoration'
  );
  result = replaceOnce(
    result,
    '      job.settings = row.settings || {};\n      jobs.set(job.jobId, job);',
    '      job.settings = row.settings || {};\n      restoreJobRuntimeState(job);\n      jobs.set(job.jobId, job);',
    'startup runtime-state restoration'
  );
  result = replaceOnce(
    result,
    "  if (job.status === 'queued' && job.attempts === 0 && job.settings.initializedForSubmission === true) startJob(job);\n  else if (job.status === 'retry_wait' && job.retryPending === true) startJob(job);",
    "  if (job.status === 'queued' && job.settings.initializedForSubmission === true) startJob(job);\n  else if (job.status === 'retry_wait' && job.retryPending === true) scheduleRetryTimer(job);\n  else if (job.status === 'processing' && job.videoId) scheduleProviderPoll(job, PROVIDER_POLL_INTERVALS_MS[0]);",
    'single-job recovery scheduler'
  );

  const jobsRouteStart = "app.get('/api/jobs/:jobId', async (req, res) => {";
  const jobsRouteEnd = "app.get('/api/videos/:videoKey/review',";
  const newJobsRoute = String.raw`app.get('/api/jobs/:jobId', async (req, res) => {
  let job = jobs.get(req.params.jobId);
  if (!job && postgresRuntime) {
    try { job = await loadPersistedJob(req.params.jobId); }
    catch (error) {
      console.error('[StoryForge] Persisted job lookup failed:', error.message);
      return res.status(503).json({ error: 'The job could not be loaded from PostgreSQL. Please retry shortly.' });
    }
  }
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  if (!job.videoId || isTerminalJobStatus(job.status)) {
    if (job.retryPending) scheduleRetryTimer(job);
    return res.json(safeJob(job));
  }
  try {
    await refreshProviderStatus(job);
    if (job.videoId && !isTerminalJobStatus(job.status)) scheduleProviderPoll(job);
    return res.json(safeJob(job));
  } catch (error) {
    if (job.videoId && !isTerminalJobStatus(job.status)) scheduleProviderPoll(job);
    return res.status(502).json({ error: 'Video provider status could not be checked. Background monitoring will retry.', jobId: job.jobId, status: job.status });
  }
});`;
  result = replaceBetween(result, jobsRouteStart, jobsRouteEnd, newJobsRoute, 'provider job status endpoint');

  result = replaceOnce(
    result,
    '      if (job.status === \'queued\' && job.attempts === 0 && job.settings.initializedForSubmission === true) startJob(job);\n      else if (job.status === \'retry_wait\' && job.retryPending === true) startJob(job);',
    '      if (job.status === \'queued\' && job.settings.initializedForSubmission === true) startJob(job);\n      else if (job.status === \'retry_wait\' && job.retryPending === true) scheduleRetryTimer(job);\n      else if (job.status === \'processing\' && job.videoId) scheduleProviderPoll(job, PROVIDER_POLL_INTERVALS_MS[0]);',
    'startup recovery scheduler'
  );

  result = replaceOnce(
    result,
    '  monitoringMaxChecks: MAX_PROVIDER_STATUS_CHECKS,',
    '  monitoringMaxChecks: MAX_PROVIDER_STATUS_CHECKS,\n    generationLimitPerHour: GENERATION_LIMIT,\n    serverSideProviderMonitoring: true,',
    'health diagnostics for generation capacity'
  );

  result = replaceOnce(
    result,
    '    if (!httpServer) return process.exit(0);',
    '    for (const timer of retryTimers.values()) clearTimeout(timer);\n    for (const timer of providerPollTimers.values()) clearTimeout(timer);\n    retryTimers.clear();\n    providerPollTimers.clear();\n    if (!httpServer) return process.exit(0);',
    'graceful scheduler shutdown'
  );

  result = replaceOnce(
    result,
    '  persistJob, loadPersistedJob, recoverPendingJobs\n};',
    '  persistJob, loadPersistedJob, recoverPendingJobs,\n  startJob, submitWithQueueRetries, refreshProviderStatus,\n  scheduleRetryTimer, scheduleProviderPoll, retryTimers, providerPollTimers\n};',
    'generation engine exports'
  );

  new vm.Script(result, { filename: 'server.js' });
  return result;
}

function patchPackageJson(source) {
  const pkg = JSON.parse(source);
  pkg.scripts = pkg.scripts || {};
  const installer = 'node apply-storyforge-server-engine-v6.js';
  for (const [key, tail] of [['start', 'node server.js'], ['test', 'node --test']]) {
    let value = String(pkg.scripts[key] || '');
    if (!value) throw new Error(`Server Engine v6 could not find package.json scripts.${key}.`);
    // The Render launcher invokes Server Engine v6 as an explicit startup
    // step, so its package.json start command must remain the launcher.
    if (key === 'start' && value.includes('node storyforge-render-start.js')) {
      pkg.scripts[key] = value;
      continue;
    }
    if (!value.includes(installer)) {
      const marker = ` && ${tail}`;
      if (!value.endsWith(tail)) throw new Error(`Server Engine v6 found an unexpected package.json scripts.${key} command.`);
      value = value.slice(0, -tail.length) + `node apply-storyforge-server-engine-v6.js && ${tail}`;
    }
    pkg.scripts[key] = value;
  }
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function atomicWrite(file, content, suffix) {
  const temporary = `${file}.${suffix}.tmp`;
  fs.writeFileSync(temporary, content, 'utf8');
  fs.renameSync(temporary, file);
}

function applyServerGenerationEngineV6(root = ROOT) {
  const serverFile = path.join(root, 'server.js');
  const packageFile = path.join(root, 'package.json');
  if (!fs.existsSync(serverFile) || !fs.existsSync(packageFile)) {
    throw new Error('Server Engine v6 requires root server.js and package.json. No files were changed.');
  }
  const serverBefore = fs.readFileSync(serverFile, 'utf8');
  const packageBefore = fs.readFileSync(packageFile, 'utf8');
  const serverAfter = patchServer(serverBefore);
  const packageAfter = patchPackageJson(packageBefore);
  new vm.Script(serverAfter, { filename: 'server.js' });
  JSON.parse(packageAfter);
  atomicWrite(serverFile, serverAfter, 'server-engine-v6');
  if (packageBefore !== packageAfter) atomicWrite(packageFile, packageAfter, 'server-engine-v6');
  return { serverChanged: serverBefore !== serverAfter, packageChanged: packageBefore !== packageAfter };
}

if (require.main === module) {
  try {
    const result = applyServerGenerationEngineV6();
    console.log(result.serverChanged || result.packageChanged
      ? '[StoryForge] Server Generation Engine v6 applied.'
      : '[StoryForge] Server Generation Engine v6 is already installed.');
  } catch (error) {
    console.error('[StoryForge] Server Generation Engine v6 stopped safely: ' + error.message);
    process.exitCode = 1;
  }
}

module.exports = { MARKER, replaceOnce, replaceBetween, patchServer, patchPackageJson, applyServerGenerationEngineV6 };
