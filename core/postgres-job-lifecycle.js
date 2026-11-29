'use strict';

const KNOWN_LOCAL_STATUSES = new Set([
  'queued', 'submitting', 'retrying', 'retry_wait',
  'processing', 'completed', 'failed', 'cancelled'
]);

function toPersistedJobStatus(status) {
  if (!KNOWN_LOCAL_STATUSES.has(status)) {
    throw new TypeError(`Unsupported in-memory job status: ${String(status)}.`);
  }
  if (status === 'submitting' || status === 'retrying' || status === 'retry_wait') return 'processing';
  if (status === 'processing') return 'provider_submitted';
  return status;
}

function toIsoTimestamp(value, fieldName) {
  if (value === undefined || value === null) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError(`${fieldName} must be a valid date or timestamp.`);
  return date.toISOString();
}

function buildPersistedJob(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) {
    throw new TypeError('A job object is required.');
  }
  if (typeof job.jobId !== 'string' || !job.jobId.trim()) {
    throw new TypeError('A persisted jobId is required.');
  }
  const attempts = Number.isInteger(job.attempts)
    ? job.attempts
    : (Number.isInteger(job.retryCount) ? job.retryCount + (job.status === 'queued' ? 0 : 1) : 0);
  if (attempts < 0) throw new RangeError('Job attempts cannot be negative.');

  const persisted = {
    jobId: job.jobId,
    status: toPersistedJobStatus(job.status),
    provider: job.provider || 'agnes',
    providerJobId: job.videoId || job.providerJobId || null,
    resultUrl: job.videoUrl || job.resultUrl || null,
    errorMessage: job.error || job.errorMessage || null,
    attempts,
    settings: job.settings && typeof job.settings === 'object' && !Array.isArray(job.settings)
      ? job.settings
      : {}
  };
  const startedAt = toIsoTimestamp(job.startedAt, 'startedAt');
  if (startedAt) persisted.startedAt = startedAt;
  const completedAt = toIsoTimestamp(job.completedAt, 'completedAt');
  if (completedAt) persisted.completedAt = completedAt;
  else if (persisted.status === 'completed') persisted.completedAt = new Date().toISOString();
  return persisted;
}

function timestampToEpoch(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const epoch = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(epoch) ? epoch : fallback;
}

function recoverPersistedJob(row, defaults = {}) {
  if (!row || typeof row !== 'object' || !row.id) {
    throw new TypeError('A persisted database job row is required.');
  }
  const settings = row.settings && typeof row.settings === 'object' && !Array.isArray(row.settings)
    ? row.settings : {};
  const attempts = Number.isInteger(row.attempts) && row.attempts >= 0 ? row.attempts : 0;
  const persistedStatus = String(row.status || 'queued');
  let status = persistedStatus === 'provider_submitted' ? 'processing' : persistedStatus;
  let error = row.error_message || undefined;

  // A provider submission that has no persisted provider ID is ambiguous after a
  // server restart. Do not submit it again automatically; that could create a duplicate.
  const effectiveProviderJobId = row.provider_job_id || row.effective_provider_job_id || null;
  const confirmedQueueRejection = persistedStatus === 'processing' && !effectiveProviderJobId &&
    settings.retryPending === true && row.latest_attempt_status === 'failed' &&
    /queue\s+is\s+full/i.test(String(row.latest_attempt_error_message || ''));
  if (confirmedQueueRejection) {
    status = 'retry_wait';
  } else if (['processing', 'provider_submitted'].includes(persistedStatus) && !effectiveProviderJobId) {
    status = 'failed';
    error = 'This job was interrupted during provider submission. It was not automatically resubmitted to avoid a duplicate generation. Please start a new generation.';
  } else if (persistedStatus === 'queued' && attempts === 0 &&
      settings.initializedForSubmission !== true) {
    status = 'failed';
    error = 'This job was not fully initialized before the server stopped. It was not automatically submitted. Please start a new generation.';
  }

  return {
    jobId: row.id,
    prompt: row.prompt || '',
    provider: row.provider || 'agnes',
    model: settings.model || defaults.model || 'agnes-video-2.5-flash',
    seconds: [4, 8, 12].includes(Number(settings.seconds)) ? Number(settings.seconds) : 8,
    aspectRatio: ['16:9', '9:16', '1:1'].includes(settings.aspectRatio) ? settings.aspectRatio : '16:9',
    settings,
    status,
    retryCount: Math.max(0, attempts),
    attempts,
    retryPending: confirmedQueueRejection,
    retryAfterMs: confirmedQueueRejection && Number.isFinite(settings.retryAfterMs) ? Math.max(0, settings.retryAfterMs) : 0,
    retryScheduledAt: confirmedQueueRejection && Number.isFinite(settings.retryScheduledAt) ? settings.retryScheduledAt : null,
    maxAttempts: Number.isInteger(row.max_attempts) ? row.max_attempts : 4,
    createdAt: timestampToEpoch(row.created_at, Date.now()),
    updatedAt: timestampToEpoch(row.updated_at, Date.now()),
    startedAt: timestampToEpoch(row.started_at, null),
    completedAt: timestampToEpoch(row.completed_at, null),
    videoId: effectiveProviderJobId,
    providerJobId: effectiveProviderJobId,
    videoUrl: row.result_url || null,
    error,
    videoKey: settings.videoKey || row.id,
    versionId: settings.versionId || undefined,
    statusChecks: 0,
    monitoringLimitReached: false
  };
}

module.exports = { toPersistedJobStatus, buildPersistedJob, recoverPersistedJob };
