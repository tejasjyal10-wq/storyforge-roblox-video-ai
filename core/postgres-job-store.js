'use strict';

const JOB_STATUSES = new Set(['queued', 'processing', 'provider_submitted', 'completed', 'failed', 'cancelled']);
const ATTEMPT_STATUSES = new Set(['started', 'submitted', 'completed', 'failed', 'cancelled']);
const JOB_UPDATE_COLUMNS = Object.freeze({
  status: 'status', provider: 'provider', providerJobId: 'provider_job_id',
  resultUrl: 'result_url', errorMessage: 'error_message', attempts: 'attempts',
  maxAttempts: 'max_attempts', startedAt: 'started_at', completedAt: 'completed_at',
  settings: 'settings'
});

function requireNonEmptyString(value, name, maxLength = 12000) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} must be a non-empty string.`);
  if (value.length > maxLength) throw new RangeError(`${name} must not exceed ${maxLength} characters.`);
  return value.trim();
}
function requirePositiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer.`);
  return value;
}
function normalizeJsonObject(value, name) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${name} must be a plain object.`);
  return value;
}

/** Persistence repository for the existing Neon schema. It never creates or alters tables. */
function createPostgresJobStore(database) {
  if (!database || typeof database.query !== 'function') {
    throw new TypeError('createPostgresJobStore requires a database query interface.');
  }

  async function getJob(jobId) {
    const id = requireNonEmptyString(jobId, 'jobId', 80);
    const result = await database.query(
      `SELECT j.*, COALESCE(j.provider_job_id, latest_attempt.provider_job_id) AS effective_provider_job_id,
              latest_attempt.latest_attempt_status,
              latest_attempt.latest_attempt_error_message
       FROM sf_jobs j
       LEFT JOIN LATERAL (
         SELECT provider_job_id, status AS latest_attempt_status,
                error_message AS latest_attempt_error_message
         FROM sf_generation_attempts
         WHERE job_id = j.id ORDER BY attempt_number DESC LIMIT 1
       ) latest_attempt ON true
       WHERE j.id = $1::uuid LIMIT 1`,
      [id]
    );
    return result.rows[0] || null;
  }

  async function listRecoverableJobs(limit = 100) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new TypeError('limit must be an integer between 1 and 500.');
    }
    const result = await database.query(
      `SELECT j.*, COALESCE(j.provider_job_id, latest_attempt.provider_job_id) AS effective_provider_job_id,
              latest_attempt.latest_attempt_status,
              latest_attempt.latest_attempt_error_message
       FROM sf_jobs j
       LEFT JOIN LATERAL (
         SELECT provider_job_id, status AS latest_attempt_status,
                error_message AS latest_attempt_error_message
         FROM sf_generation_attempts
         WHERE job_id = j.id ORDER BY attempt_number DESC LIMIT 1
       ) latest_attempt ON true
       WHERE j.status IN ('queued', 'processing', 'provider_submitted')
       ORDER BY j.created_at ASC
       LIMIT $1`,
      [limit]
    );
    return result.rows || [];
  }

  async function createJob({
    prompt, settings = {}, provider = 'agnes', maxAttempts = 4, idempotencyKey = null
  } = {}) {
    const safePrompt = requireNonEmptyString(prompt, 'prompt');
    const safeSettings = normalizeJsonObject(settings, 'settings');
    const safeProvider = provider == null ? null : requireNonEmptyString(provider, 'provider', 120);
    requirePositiveInteger(maxAttempts, 'maxAttempts');
    let safeIdempotencyKey = null;
    if (idempotencyKey !== null && idempotencyKey !== undefined && idempotencyKey !== '') {
      safeIdempotencyKey = requireNonEmptyString(idempotencyKey, 'idempotencyKey', 200);
    }

    const result = await database.query(
      `INSERT INTO sf_jobs (prompt, settings, provider, max_attempts, idempotency_key)
       VALUES ($1, $2::jsonb, $3, $4, $5)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [safePrompt, JSON.stringify(safeSettings), safeProvider, maxAttempts, safeIdempotencyKey]
    );
    if (result.rows[0]) return { job: result.rows[0], created: true };
    if (!safeIdempotencyKey) throw new Error('The database did not return the newly inserted job.');
    const existing = await database.query(
      'SELECT * FROM sf_jobs WHERE idempotency_key = $1 LIMIT 1', [safeIdempotencyKey]
    );
    if (!existing.rows[0]) throw new Error('The idempotent job could not be found after a uniqueness conflict.');
    return { job: existing.rows[0], created: false };
  }

  async function addEvent(jobId, eventType, message = null, metadata = {}) {
    const id = requireNonEmptyString(jobId, 'jobId', 80);
    const type = requireNonEmptyString(eventType, 'eventType', 120);
    const safeMetadata = normalizeJsonObject(metadata, 'metadata');
    if (message !== null && typeof message !== 'string') throw new TypeError('message must be a string or null.');
    const result = await database.query(
      `INSERT INTO sf_job_events (job_id, event_type, message, metadata)
       VALUES ($1::uuid, $2, $3, $4::jsonb)
       RETURNING id, job_id, event_type, message, metadata, created_at`,
      [id, type, message, JSON.stringify(safeMetadata)]
    );
    return result.rows[0] || null;
  }

  async function startAttempt(jobId, attemptNumber, provider = 'agnes') {
    const id = requireNonEmptyString(jobId, 'jobId', 80);
    requirePositiveInteger(attemptNumber, 'attemptNumber');
    const safeProvider = provider == null ? null : requireNonEmptyString(provider, 'provider', 120);
    const result = await database.query(
      `WITH updated_job AS (
         UPDATE sf_jobs
         SET attempts = GREATEST(attempts, $2), status = 'processing',
             started_at = COALESCE(started_at, now()), updated_at = now()
         WHERE id = $1::uuid AND $2 <= max_attempts
         RETURNING id
       )
       INSERT INTO sf_generation_attempts (job_id, attempt_number, provider)
       SELECT id, $2, $3 FROM updated_job
       ON CONFLICT (job_id, attempt_number) DO NOTHING RETURNING *`,
      [id, attemptNumber, safeProvider]
    );
    if (result.rows[0]) return result.rows[0];
    const existing = await database.query(
      `SELECT * FROM sf_generation_attempts
       WHERE job_id = $1::uuid AND attempt_number = $2 LIMIT 1`,
      [id, attemptNumber]
    );
    if (existing.rows[0]) return existing.rows[0];
    const job = await getJob(id);
    if (!job) throw new Error('Cannot start an attempt for a job that does not exist.');
    throw new Error('The job has reached its configured maximum number of attempts.');
  }

  async function finishAttempt(jobId, attemptNumber, {
    status, providerJobId = null, errorMessage = null
  } = {}) {
    const id = requireNonEmptyString(jobId, 'jobId', 80);
    requirePositiveInteger(attemptNumber, 'attemptNumber');
    if (!ATTEMPT_STATUSES.has(status)) throw new TypeError(`Unsupported attempt status: ${String(status)}.`);
    if (providerJobId !== null && typeof providerJobId !== 'string') throw new TypeError('providerJobId must be a string or null.');
    if (errorMessage !== null && typeof errorMessage !== 'string') throw new TypeError('errorMessage must be a string or null.');
    const result = await database.query(
      `UPDATE sf_generation_attempts
       SET status = $3, provider_job_id = COALESCE($4, provider_job_id),
           error_message = $5,
           finished_at = CASE WHEN $3 = 'started' THEN NULL ELSE COALESCE(finished_at, now()) END
       WHERE job_id = $1::uuid AND attempt_number = $2 RETURNING *`,
      [id, attemptNumber, status, providerJobId, errorMessage]
    );
    return result.rows[0] || null;
  }

  async function updateJob(jobId, updates = {}) {
    const id = requireNonEmptyString(jobId, 'jobId', 80);
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      throw new TypeError('updates must be an object.');
    }
    const entries = Object.entries(updates);
    for (const [key] of entries) {
      if (!Object.prototype.hasOwnProperty.call(JOB_UPDATE_COLUMNS, key)) {
        throw new TypeError(`Unsupported job update field: ${key}.`);
      }
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'status') && !JOB_STATUSES.has(updates.status)) {
      throw new TypeError(`Unsupported persisted job status: ${String(updates.status)}.`);
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'settings')) normalizeJsonObject(updates.settings, 'settings');
    for (const key of ['attempts', 'maxAttempts']) {
      if (Object.prototype.hasOwnProperty.call(updates, key) &&
          (!Number.isInteger(updates[key]) || updates[key] < (key === 'attempts' ? 0 : 1))) {
        throw new TypeError(`${key} must be a valid integer.`);
      }
    }
    if (entries.length === 0) return getJob(id);
    const assignments = [];
    const values = [];
    for (const [key, originalValue] of entries) {
      const column = JOB_UPDATE_COLUMNS[key];
      const value = key === 'settings' ? JSON.stringify(originalValue) : originalValue;
      values.push(value);
      assignments.push(key === 'settings' ? `${column} = $${values.length}::jsonb` : `${column} = $${values.length}`);
    }
    values.push(id);
    const result = await database.query(
      `UPDATE sf_jobs SET ${assignments.join(', ')}, updated_at = now()
       WHERE id = $${values.length}::uuid RETURNING *`,
      values
    );
    return result.rows[0] || null;
  }

  return Object.freeze({ createJob, getJob, listRecoverableJobs, addEvent, startAttempt, finishAttempt, updateJob });
}

module.exports = { createPostgresJobStore, JOB_STATUSES, ATTEMPT_STATUSES };
