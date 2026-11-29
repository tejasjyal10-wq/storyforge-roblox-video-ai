'use strict';

const { buildPersistedJob } = require('./postgres-job-lifecycle');

/**
 * Adapter between StoryForge's live job object and the existing PostgreSQL store.
 * All state conversions pass through the lifecycle mapper so transient in-memory
 * states never leak into the database status constraint.
 */
function createPostgresJobBridge(store) {
  if (!store || typeof store.createJob !== 'function' ||
      typeof store.updateJob !== 'function' || typeof store.addEvent !== 'function' ||
      typeof store.startAttempt !== 'function' || typeof store.finishAttempt !== 'function') {
    throw new TypeError('A compatible PostgreSQL job store is required.');
  }

  function requireAttemptNumber(value) {
    if (!Number.isInteger(value) || value < 1) throw new TypeError('attemptNumber must be a positive integer.');
  }

  async function create(job, options = {}) {
    if (!job || typeof job !== 'object' || Array.isArray(job)) throw new TypeError('job is required');
    const prompt = job.prompt || job.idea;
    const settings = options.settings || job.settings || job.input || {};
    const result = await store.createJob({
      prompt,
      settings,
      provider: options.provider || job.provider || 'agnes',
      maxAttempts: options.maxAttempts || job.maxAttempts || 4,
      idempotencyKey: options.idempotencyKey || job.idempotencyKey || null
    });
    const row = result && result.job ? result.job : result;
    if (!row || !row.id) throw new Error('PostgreSQL job store did not return a persisted job row.');

    job.jobId = row.id;
    job.status = row.status;
    job.provider = row.provider || options.provider || 'agnes';
    job.attempts = Number.isInteger(row.attempts) ? row.attempts : 0;
    job.maxAttempts = Number.isInteger(row.max_attempts) ? row.max_attempts : (options.maxAttempts || 4);
    if (row.settings && typeof row.settings === 'object') job.settings = row.settings;

    if (!result || result.created !== false) {
      await store.addEvent(row.id, 'job_created', 'Generation job persisted', {
        provider: job.provider
      });
    }
    return row;
  }

  async function sync(job, eventType = 'job_updated', message = null, metadata = {}) {
    if (!job || !job.jobId) throw new TypeError('Persisted jobId is required');
    const snapshot = buildPersistedJob(job);
    const fields = {
      status: snapshot.status,
      provider: snapshot.provider,
      providerJobId: snapshot.providerJobId,
      resultUrl: snapshot.resultUrl,
      errorMessage: snapshot.errorMessage,
      attempts: snapshot.attempts,
      settings: snapshot.settings
    };
    if (Number.isInteger(job.maxAttempts) && job.maxAttempts > 0) fields.maxAttempts = job.maxAttempts;
    if (snapshot.startedAt !== undefined) fields.startedAt = snapshot.startedAt;
    if (snapshot.completedAt !== undefined) fields.completedAt = snapshot.completedAt;

    const row = await store.updateJob(job.jobId, fields);
    if (row) await store.addEvent(job.jobId, eventType, message, metadata);
    return row;
  }

  async function beginAttempt(job, attemptNumber, provider = 'agnes') {
    if (!job || !job.jobId) throw new TypeError('Persisted jobId is required');
    requireAttemptNumber(attemptNumber);
    const row = await store.startAttempt(job.jobId, attemptNumber, provider);
    if (row) {
      await store.addEvent(job.jobId, 'attempt_started', 'Provider attempt started', {
        attemptNumber: row.attempt_number || attemptNumber, provider
      });
    }
    return row;
  }

  async function finishAttempt(job, attemptNumber, outcome = {}) {
    if (!job || !job.jobId) throw new TypeError('Persisted jobId is required');
    requireAttemptNumber(attemptNumber);
    const row = await store.finishAttempt(job.jobId, attemptNumber, outcome);
    if (row) {
      await store.addEvent(job.jobId, 'attempt_finished', 'Provider attempt finished', {
        attemptNumber, status: row.status
      });
    }
    return row;
  }

  return Object.freeze({ create, sync, beginAttempt, finishAttempt });
}

module.exports = { createPostgresJobBridge };
