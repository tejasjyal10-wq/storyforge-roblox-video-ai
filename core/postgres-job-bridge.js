'use strict';

/**
 * Adapter between StoryForge's in-memory job object and the PostgreSQL job
 * repository. This module does not modify server.js or make network calls.
 *
 * Store contract (from postgres-job-store.js):
 * - createJob(input) -> { job, created }
 * - startAttempt(jobId, attemptNumber, provider)
 * - finishAttempt(jobId, attemptNumber, outcome)
 */
function createPostgresJobBridge(store) {
  if (!store || typeof store.createJob !== 'function' ||
      typeof store.updateJob !== 'function' || typeof store.addEvent !== 'function' ||
      typeof store.startAttempt !== 'function' || typeof store.finishAttempt !== 'function') {
    throw new TypeError('A compatible PostgreSQL job store is required.');
  }

  function requireAttemptNumber(value) {
    if (!Number.isInteger(value) || value < 1) {
      throw new TypeError('attemptNumber must be a positive integer.');
    }
  }

  async function create(job, options = {}) {
    if (!job || typeof job !== 'object' || Array.isArray(job)) {
      throw new TypeError('job is required');
    }

    const prompt = job.prompt || job.idea;
    const settings = options.settings || job.settings || job.input || {};
    const result = await store.createJob({
      prompt,
      settings,
      provider: options.provider || job.provider || 'agnes',
      maxAttempts: options.maxAttempts || 4,
      idempotencyKey: options.idempotencyKey || job.idempotencyKey || null
    });

    // The repository deliberately returns { job, created }, not a bare row.
    const row = result && result.job ? result.job : result;
    if (!row || !row.id) {
      throw new Error('PostgreSQL job store did not return a persisted job row.');
    }

    // PostgreSQL UUID is the canonical persisted/API identifier. Route
    // integration must keep this opaque string consistent throughout a job.
    job.jobId = row.id;
    job.status = row.status;
    if (Number.isInteger(row.attempts)) job.attempts = row.attempts;

    // Do not duplicate the creation event when idempotency returned an
    // already-existing record.
    if (!result || result.created !== false) {
      await store.addEvent(row.id, 'job_created', 'Generation job persisted', {
        provider: row.provider || options.provider || job.provider || 'agnes'
      });
    }
    return row;
  }

  async function sync(job, eventType = 'job_updated', message = null, metadata = {}) {
    if (!job || !job.jobId) throw new TypeError('Persisted jobId is required');
    const fields = {};
    const mapping = {
      status: 'status',
      provider: 'provider',
      providerJobId: 'providerJobId',
      resultUrl: 'resultUrl',
      errorMessage: 'errorMessage',
      attempts: 'attempts'
    };
    for (const [source, target] of Object.entries(mapping)) {
      if (job[source] !== undefined) fields[target] = job[source];
    }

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
        attemptNumber: row.attempt_number || attemptNumber,
        provider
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
        attemptNumber,
        status: row.status
      });
    }
    return row;
  }

  return Object.freeze({ create, sync, beginAttempt, finishAttempt });
}

module.exports = { createPostgresJobBridge };
