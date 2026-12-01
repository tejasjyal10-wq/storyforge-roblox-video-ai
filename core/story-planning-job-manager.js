'use strict';

const crypto = require('node:crypto');

const PLANNING_PROVIDER = 'storyforge-planner';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_RECOVERY_JOBS = 50;

function asObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {}
  }
  return {};
}

function safeError(error) {
  const message = error && typeof error.message === 'string' ? error.message : 'The supervised story plan failed.';
  return message.trim().slice(0, 1200) || 'The supervised story plan failed.';
}

function makeIdempotencyKey(requestKey) {
  const value = typeof requestKey === 'string' && requestKey.trim()
    ? requestKey.trim().slice(0, 500)
    : crypto.randomUUID();
  return `storyplan_${crypto.createHash('sha256').update(value).digest('hex')}`;
}

function createStoryPlanningJobManager({ database, run, logger = console } = {}) {
  if (typeof run !== 'function') throw new TypeError('Story planning job manager requires a run function.');
  const persistent = Boolean(database && database.configured !== false && typeof database.query === 'function');
  const memoryJobs = new Map();
  const activeJobs = new Set();

  async function addEvent(jobId, eventType, message, metadata = {}) {
    if (!persistent) return;
    try {
      await database.query(
        `INSERT INTO sf_job_events (job_id, event_type, message, metadata)
         VALUES ($1::uuid, $2, $3, $4::jsonb)`,
        [jobId, eventType, message || null, JSON.stringify(metadata)]
      );
    } catch (error) {
      logger.warn?.(`[StoryForge planning] Could not write job event: ${safeError(error)}`);
    }
  }

  async function updatePersistent(jobId, { status, settings, errorMessage = null } = {}) {
    const result = await database.query(
      `UPDATE sf_jobs
       SET status = $2,
           settings = $3::jsonb,
           error_message = $4,
           started_at = CASE WHEN $2 = 'processing' THEN COALESCE(started_at, now()) ELSE started_at END,
           completed_at = CASE WHEN $2 IN ('completed', 'failed', 'cancelled') THEN now() ELSE NULL END,
           updated_at = now()
       WHERE id = $1::uuid AND provider = $5
       RETURNING id, status, settings, error_message, created_at, updated_at`,
      [jobId, status, JSON.stringify(settings), errorMessage, PLANNING_PROVIDER]
    );
    if (!result.rows?.[0]) throw new Error('The saved story-planning job could not be updated.');
    return result.rows[0];
  }

  function normalizeRow(row) {
    const settings = asObject(row.settings);
    return {
      jobId: String(row.id),
      status: String(row.status || 'queued'),
      settings,
      error: row.error_message || null,
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null
    };
  }

  async function execute(job) {
    if (!job || !job.jobId || activeJobs.has(job.jobId)) return;
    activeJobs.add(job.jobId);
    try {
      job.status = 'processing';
      job.error = null;
      if (persistent) {
        await updatePersistent(job.jobId, { status: 'processing', settings: job.settings });
        await addEvent(job.jobId, 'story_plan_started', 'Supervised story planning started.', { model: job.settings.plannerModel || null });
      } else {
        memoryJobs.set(job.jobId, job);
      }

      const result = await run(job.settings.request);
      if (!result || typeof result !== 'object' || !Array.isArray(result.scenes) || !Array.isArray(result.scenePrompts)) {
        throw new Error('The planning supervisor returned an incomplete plan. No video clips were submitted.');
      }
      job.settings = { ...job.settings, result, progress: 100 };
      job.status = 'completed';
      job.error = null;
      if (persistent) {
        await updatePersistent(job.jobId, { status: 'completed', settings: job.settings, errorMessage: null });
        await addEvent(job.jobId, 'story_plan_completed', 'Supervised story planning completed.', { sceneCount: result.scenes.length });
      } else {
        memoryJobs.set(job.jobId, job);
      }
    } catch (error) {
      job.status = 'failed';
      job.error = safeError(error);
      job.settings = { ...job.settings, progress: 100 };
      if (persistent) {
        try {
          await updatePersistent(job.jobId, { status: 'failed', settings: job.settings, errorMessage: job.error });
          await addEvent(job.jobId, 'story_plan_failed', job.error);
        } catch (persistError) {
          logger.error?.(`[StoryForge planning] Could not persist planning failure: ${safeError(persistError)}`);
        }
      } else {
        memoryJobs.set(job.jobId, job);
      }
      logger.error?.(`[StoryForge planning] Job ${job.jobId} failed: ${job.error}`);
    } finally {
      activeJobs.delete(job.jobId);
    }
  }

  async function create({ request, requestKey, plannerModel } = {}) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new TypeError('A normalized story-planning request is required.');
    }
    const idempotencyKey = makeIdempotencyKey(requestKey);
    const requestHash = crypto.createHash('sha256').update(JSON.stringify(request)).digest('hex');
    let job;
    let created = false;

    if (persistent) {
      const settings = { jobType: 'supervised_story_plan', request, requestHash, plannerModel: plannerModel || null, progress: 0 };
      const inserted = await database.query(
        `INSERT INTO sf_jobs (prompt, settings, provider, max_attempts, idempotency_key)
         VALUES ($1, $2::jsonb, $3, 1, $4)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id, status, settings, error_message, created_at, updated_at`,
        [request.storyIdea, JSON.stringify(settings), PLANNING_PROVIDER, idempotencyKey]
      );
      let row = inserted.rows?.[0];
      if (row) {
        created = true;
        await addEvent(row.id, 'story_plan_job_created', 'Supervised story-planning job saved.', { sceneCount: request.sceneCount });
      } else {
        const existing = await database.query(
          `SELECT id, status, settings, error_message, created_at, updated_at
           FROM sf_jobs WHERE idempotency_key = $1 AND provider = $2 LIMIT 1`,
          [idempotencyKey, PLANNING_PROVIDER]
        );
        row = existing.rows?.[0];
        if (!row) throw new Error('The saved story-planning job could not be found after an idempotency conflict.');
        const priorSettings = asObject(row.settings);
        if (priorSettings.requestHash && priorSettings.requestHash !== requestHash) {
          throw new Error('This planning request key was already used for a different story. Start a new planning attempt.');
        }
      }
      job = normalizeRow(row);
    } else {
      const existing = [...memoryJobs.values()].find(item => item.idempotencyKey === idempotencyKey);
      if (existing) {
        if (existing.settings.requestHash !== requestHash) throw new Error('This planning request key was already used for a different story. Start a new planning attempt.');
        job = existing;
      } else {
        const jobId = `local-plan-${crypto.randomUUID()}`;
        job = {
          jobId,
          status: 'queued',
          error: null,
          idempotencyKey,
          settings: { jobType: 'supervised_story_plan', request, requestHash, plannerModel: plannerModel || null, progress: 0 },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        memoryJobs.set(jobId, job);
        created = true;
      }
    }

    if (job.status === 'queued' || job.status === 'processing') void execute(job);
    return { jobId: job.jobId, status: job.status, created };
  }

  async function get(jobId) {
    if (typeof jobId !== 'string' || !jobId.trim()) throw new TypeError('A planning job ID is required.');
    let job;
    if (persistent) {
      if (!UUID_PATTERN.test(jobId)) return null;
      const result = await database.query(
        `SELECT id, status, settings, error_message, created_at, updated_at
         FROM sf_jobs WHERE id = $1::uuid AND provider = $2 LIMIT 1`,
        [jobId, PLANNING_PROVIDER]
      );
      if (!result.rows?.[0]) return null;
      job = normalizeRow(result.rows[0]);
    } else {
      job = memoryJobs.get(jobId) || null;
      if (!job) return null;
    }
    return {
      ok: true,
      jobId: job.jobId,
      status: job.status,
      progress: Number(job.settings.progress) || (job.status === 'completed' ? 100 : 0),
      result: job.status === 'completed' ? job.settings.result || null : null,
      error: job.status === 'failed' ? job.error || 'The supervised story plan failed.' : undefined,
      plannerModel: job.settings.plannerModel || undefined,
      createdAt: job.createdAt || undefined,
      updatedAt: job.updatedAt || undefined
    };
  }

  async function recover() {
    if (!persistent) return { recovered: 0 };
    const result = await database.query(
      `SELECT id, status, settings, error_message, created_at, updated_at
       FROM sf_jobs
       WHERE provider = $1 AND status IN ('queued', 'processing')
       ORDER BY created_at ASC LIMIT $2`,
      [PLANNING_PROVIDER, MAX_RECOVERY_JOBS]
    );
    let recovered = 0;
    for (const row of result.rows || []) {
      const job = normalizeRow(row);
      if (!job.settings.request || typeof job.settings.request !== 'object') {
        await updatePersistent(job.jobId, {
          status: 'failed', settings: job.settings,
          errorMessage: 'The saved planning request is incomplete and could not be resumed. Please start a new plan.'
        });
        continue;
      }
      if (!activeJobs.has(job.jobId)) {
        void execute(job);
        recovered += 1;
      }
    }
    return { recovered };
  }

  return Object.freeze({ create, get, recover, persistent });
}

module.exports = { createStoryPlanningJobManager, PLANNING_PROVIDER, makeIdempotencyKey };
