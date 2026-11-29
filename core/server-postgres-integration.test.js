'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;

const JOB_ID = '00000000-0000-4000-8000-000000000001';

class FakePool {
  constructor(options) {
    this.options = options;
    this.jobs = new Map();
    this.attempts = new Map();
    this.events = [];
    this.calls = [];
    this.failQueries = false;
    FakePool.latest = this;
  }
  async query(sql, params = []) {
    this.calls.push({ sql, params });
    if (this.failQueries) throw new Error('simulated database outage');
    if (/SELECT 1 AS ok/.test(sql)) return { rows: [{ ok: 1 }] };
    if (/INSERT INTO sf_jobs/.test(sql)) {
      const row = {
        id: JOB_ID, prompt: params[0], settings: JSON.parse(params[1]),
        provider: params[2], max_attempts: params[3], idempotency_key: params[4],
        status: 'queued', attempts: 0, created_at: new Date(), updated_at: new Date(),
        started_at: null, completed_at: null, provider_job_id: null, result_url: null, error_message: null
      };
      this.jobs.set(JOB_ID, row);
      return { rows: [{ ...row }] };
    }
    if (/INSERT INTO sf_job_events/.test(sql)) {
      const event = {
        id: this.events.length + 1, job_id: params[0], event_type: params[1],
        message: params[2], metadata: JSON.parse(params[3]), created_at: new Date()
      };
      this.events.push(event);
      return { rows: [event] };
    }
    if (/WITH updated_job AS/.test(sql)) {
      const row = this.jobs.get(params[0]);
      if (!row || params[1] > row.max_attempts) return { rows: [] };
      row.attempts = Math.max(row.attempts, params[1]);
      row.status = 'processing';
      row.started_at = row.started_at || new Date();
      const attempt = {
        job_id: params[0], attempt_number: params[1], provider: params[2],
        provider_job_id: null, status: 'started', error_message: null, started_at: new Date()
      };
      this.attempts.set(`${params[0]}:${params[1]}`, attempt);
      return { rows: [{ ...attempt }] };
    }
    if (/UPDATE sf_generation_attempts/.test(sql)) {
      const key = `${params[0]}:${params[1]}`;
      const attempt = this.attempts.get(key);
      if (!attempt) return { rows: [] };
      attempt.status = params[2];
      attempt.provider_job_id = params[3] || attempt.provider_job_id;
      attempt.error_message = params[4];
      attempt.finished_at = params[2] === 'started' ? null : new Date();
      return { rows: [{ ...attempt }] };
    }
    if (/SELECT \* FROM sf_generation_attempts/.test(sql)) {
      const attempt = this.attempts.get(`${params[0]}:${params[1]}`);
      return { rows: attempt ? [{ ...attempt }] : [] };
    }
    if (/UPDATE sf_jobs/.test(sql)) {
      const id = params[params.length - 1];
      const row = this.jobs.get(id);
      if (!row) return { rows: [] };
      const assignments = sql.match(/SET ([\s\S]*?), updated_at = now\(\)/)?.[1] || '';
      const nameToColumn = {
        status: 'status', provider: 'provider', provider_job_id: 'provider_job_id',
        result_url: 'result_url', error_message: 'error_message', attempts: 'attempts',
        max_attempts: 'max_attempts', started_at: 'started_at',
        completed_at: 'completed_at', settings: 'settings'
      };
      for (const part of assignments.split(',')) {
        const m = part.trim().match(/^([a-z_]+)\s*=\s*\$(\d+)/);
        if (!m) continue;
        const column = m[1], index = Number(m[2]) - 1;
        let value = params[index];
        if (column === 'settings' && typeof value === 'string') value = JSON.parse(value);
        row[nameToColumn[column] || column] = value;
      }
      row.updated_at = new Date();
      return { rows: [{ ...row }] };
    }
    const withLatestAttempt = row => {
      if (!row) return null;
      const latest = [...this.attempts.values()]
        .filter(attempt => attempt.job_id === row.id)
        .sort((a, b) => b.attempt_number - a.attempt_number)[0];
      return {
        ...row,
        effective_provider_job_id: row.provider_job_id || latest?.provider_job_id || null,
        latest_attempt_status: latest?.status || null,
        latest_attempt_error_message: latest?.error_message || null
      };
    };
    if (/WHERE j\.status IN \('queued', 'processing', 'provider_submitted'\)/.test(sql)) {
      return { rows: [...this.jobs.values()].filter(row => ['queued', 'processing', 'provider_submitted'].includes(row.status)).map(withLatestAttempt) };
    }
    if (/FROM sf_jobs j/.test(sql) && /WHERE j\.id = \$1::uuid/.test(sql)) {
      return { rows: [withLatestAttempt(this.jobs.get(params[0]))].filter(Boolean) };
    }
    throw new Error(`FakePool received unexpected SQL: ${sql}`);
  }
  async end() {}
}

function makeExpress() {
  const routes = [];
  const app = {
    routes,
    use() {},
    get(path, handler) { routes.push({ method: 'get', path, handler }); },
    post(path, handler) { routes.push({ method: 'post', path, handler }); },
    listen() { throw new Error('listen must not be called in this unit test'); }
  };
  const express = () => app;
  express.json = () => (_req, _res, next) => next && next();
  express.static = () => (_req, _res, next) => next && next();
  express._app = app;
  return express;
}

const expressStub = makeExpress();
Module._load = function(request, parent, isMain) {
  if (request === 'express') return expressStub;
  if (request === 'pg') return { Pool: FakePool };
  if (request === './storyforge-learning') return { createLearningRouter: () => (_req, _res, next) => next && next() };
  if (request === './storyforge-local-planner') return { splitStoryIntoScenes: text => [text] };
  return originalLoad.call(this, request, parent, isMain);
};

process.env.DATABASE_URL = 'postgres://unit-test/db';
process.env.AGNES_API_KEY = 'unit-test-provider-key';
const server = require('../server');
const app = expressStub._app;

function responseCapture() {
  return {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    sendStatus(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; return this; }
  };
}
function route(method, path) {
  const found = app.routes.find(item => item.method === method && item.path === path);
  assert.ok(found, `missing ${method.toUpperCase()} ${path}`);
  return found.handler;
}

test('real /api/generate handler persists the job before submitting to Agnes', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200, text: async () => JSON.stringify({ video_id: 'agnes-job-1' })
  });
  try {
    const req = {
      body: { prompt: 'A small forest adventure', seconds: 8, aspect_ratio: '16:9' },
      ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' }
    };
    const res = responseCapture();
    await route('post', '/api/generate')(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.jobId, JOB_ID);
    assert.equal(server.jobs.has(JOB_ID), true);

    // Let the fire-and-track submission promise finish.
    for (let i = 0; i < 20 && FakePool.latest.jobs.get(JOB_ID).status !== 'provider_submitted'; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const row = FakePool.latest.jobs.get(JOB_ID);
    assert.equal(row.status, 'provider_submitted');
    assert.equal(row.provider_job_id, 'agnes-job-1');
    assert.equal(FakePool.latest.attempts.get(`${JOB_ID}:1`).status, 'submitted');
    assert.ok(FakePool.latest.events.some(event => event.event_type === 'job_created'));
    assert.ok(FakePool.latest.events.some(event => event.event_type === 'provider_submitted'));
  } finally {
    global.fetch = originalFetch;
  }
});

test('health reports a live SELECT 1 PostgreSQL check without revealing credentials', async () => {
  const res = responseCapture();
  await route('get', '/api/health')({}, res);
  assert.equal(res.body.database.configured, true);
  assert.equal(res.body.database.connected, true);
  assert.equal(res.body.persistence, 'postgresql');
  assert.equal(JSON.stringify(res.body).includes('unit-test/db'), false);
});

test('health returns 503 when the configured PostgreSQL connection is unavailable', async () => {
  const pool = FakePool.latest;
  pool.failQueries = true;
  try {
    const res = responseCapture();
    await route('get', '/api/health')({}, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.database.configured, true);
    assert.equal(res.body.database.connected, false);
  } finally {
    pool.failQueries = false;
  }
});

test('job status polling persists Agnes completion and the video URL', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200, text: async () => JSON.stringify({
      status: 'completed', url: 'https://cdn.example.test/final.mp4'
    })
  });
  try {
    const res = responseCapture();
    await route('get', '/api/jobs/:jobId')({ params: { jobId: JOB_ID } }, res);
    assert.equal(res.body.status, 'completed');
    assert.equal(res.body.videoUrl, 'https://cdn.example.test/final.mp4');
    assert.equal(FakePool.latest.jobs.get(JOB_ID).status, 'completed');
    assert.equal(FakePool.latest.jobs.get(JOB_ID).result_url, 'https://cdn.example.test/final.mp4');
    assert.equal(FakePool.latest.attempts.get(`${JOB_ID}:1`).status, 'completed');
  } finally {
    global.fetch = originalFetch;
  }
});

test('persisted job can be reloaded after its in-memory entry is removed', async () => {
  server.jobs.delete(JOB_ID);
  const job = await server.loadPersistedJob(JOB_ID);
  assert.equal(job.jobId, JOB_ID);
  assert.equal(job.status, 'completed');
  assert.equal(job.videoUrl, 'https://cdn.example.test/final.mp4');
  assert.equal(server.jobs.has(JOB_ID), true);
});

test.after(() => {
  Module._load = originalLoad;
  if (server.postgresRuntime) server.postgresRuntime.close().catch(() => {});
});


test('generation fails closed when PostgreSQL cannot save a job', async () => {
  const pool = FakePool.latest;
  pool.failQueries = true;
  let providerCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    providerCalls += 1;
    return { ok: true, status: 200, text: async () => JSON.stringify({ video_id: 'should-not-exist' }) };
  };
  try {
    const res = responseCapture();
    await route('post', '/api/generate')({
      body: { prompt: 'Must not submit without persistence', seconds: 8, aspect_ratio: '16:9' },
      ip: '127.0.0.2', socket: { remoteAddress: '127.0.0.2' }
    }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(providerCalls, 0);
  } finally {
    pool.failQueries = false;
    global.fetch = originalFetch;
  }
});

test('invalid non-UUID job IDs are rejected before a PostgreSQL UUID cast', async () => {
  assert.equal(await server.loadPersistedJob('sf_legacy_custom_id'), null);
});

test('startup recovery restores submitted jobs without submitting to Agnes again', async () => {
  const pool = FakePool.latest;
  const recoveryId = '00000000-0000-4000-8000-000000000002';
  pool.jobs.set(recoveryId, {
    id: recoveryId, prompt: 'Recover existing generation',
    settings: { model: 'agnes-test', seconds: 8, aspectRatio: '16:9', videoKey: recoveryId, versionId: 'ver-recovered', initializedForSubmission: true },
    provider: 'agnes', max_attempts: 4, status: 'provider_submitted', attempts: 1,
    created_at: new Date(), updated_at: new Date(), started_at: new Date(), completed_at: null,
    provider_job_id: 'agnes-already-submitted', result_url: null, error_message: null
  });
  server.jobs.delete(recoveryId);
  let providerCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    providerCalls += 1;
    return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'processing' }) };
  };
  try {
    await server.recoverPendingJobs();
    const recovered = server.jobs.get(recoveryId);
    assert.ok(recovered);
    assert.equal(recovered.videoId, 'agnes-already-submitted');
    assert.equal(recovered.status, 'processing');
    assert.equal(providerCalls, 0);
  } finally {
    global.fetch = originalFetch;
    server.jobs.delete(recoveryId);
    pool.jobs.delete(recoveryId);
  }
});


test('provider rejection is saved as a failed job and failed attempt', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: false, status: 400,
    text: async () => JSON.stringify({ message: 'Provider rejected the test prompt' })
  });
  try {
    const res = responseCapture();
    await route('post', '/api/generate')({
      body: { prompt: 'Provider rejection test', seconds: 8, aspect_ratio: '16:9' },
      ip: '127.0.0.3', socket: { remoteAddress: '127.0.0.3' }
    }, res);
    assert.equal(res.statusCode, 200);
    const jobId = res.body.jobId;
    for (let i = 0; i < 30 && FakePool.latest.jobs.get(jobId).status !== 'failed'; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(FakePool.latest.jobs.get(jobId).status, 'failed');
    assert.equal(FakePool.latest.jobs.get(jobId).error_message, 'Provider 400: Provider rejected the test prompt');
    assert.equal(FakePool.latest.attempts.get(`${jobId}:1`).status, 'failed');
    assert.ok(FakePool.latest.events.some(event => event.job_id === jobId && event.event_type === 'generation_failed'));
  } finally {
    global.fetch = originalFetch;
  }
});


test('provider ID on the attempt row is enough to recover if the job-row update lagged', async () => {
  const pool = FakePool.latest;
  const recoverId = '00000000-0000-4000-8000-000000000003';
  pool.jobs.set(recoverId, {
    id: recoverId, prompt: 'Job with provider ID on attempt only',
    settings: { model: 'agnes-test', seconds: 8, aspectRatio: '16:9', videoKey: recoverId, initializedForSubmission: true },
    provider: 'agnes', max_attempts: 4, status: 'processing', attempts: 1,
    created_at: new Date(), updated_at: new Date(), started_at: new Date(), completed_at: null,
    provider_job_id: null, result_url: null, error_message: null
  });
  pool.attempts.set(`${recoverId}:1`, {
    job_id: recoverId, attempt_number: 1, provider: 'agnes',
    provider_job_id: 'agnes-id-from-attempt', status: 'submitted', error_message: null
  });
  const job = await server.loadPersistedJob(recoverId);
  assert.equal(job.videoId, 'agnes-id-from-attempt');
  assert.equal(job.status, 'processing');
  server.jobs.delete(recoverId);
  pool.jobs.delete(recoverId);
  pool.attempts.delete(`${recoverId}:1`);
});


test('queue-full retry records both attempts and persists the successful provider ID', async () => {
  const originalFetch = global.fetch;
  const originalSetTimeout = global.setTimeout;
  let providerCalls = 0;
  global.setTimeout = (callback, ms, ...args) => {
    if ([30000, 60000, 120000].includes(ms)) {
      const handle = { unref() {} };
      queueMicrotask(() => callback(...args));
      return handle;
    }
    return originalSetTimeout(callback, ms, ...args);
  };
  global.fetch = async () => {
    providerCalls += 1;
    if (providerCalls === 1) {
      return {
        ok: false, status: 503,
        text: async () => JSON.stringify({ message: 'The provider queue is full' })
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ video_id: 'agnes-after-retry' }) };
  };
  try {
    const res = responseCapture();
    await route('post', '/api/generate')({
      body: { prompt: 'Queue retry test', seconds: 8, aspect_ratio: '16:9' },
      ip: '127.0.0.4', socket: { remoteAddress: '127.0.0.4' }
    }, res);
    assert.equal(res.statusCode, 200);
    const jobId = res.body.jobId;
    for (let i = 0; i < 50 && FakePool.latest.jobs.get(jobId).status !== 'provider_submitted'; i++) {
      await new Promise(resolve => originalSetTimeout(resolve, 5));
    }
    assert.equal(providerCalls, 2);
    assert.equal(FakePool.latest.jobs.get(jobId).status, 'provider_submitted');
    assert.equal(FakePool.latest.jobs.get(jobId).provider_job_id, 'agnes-after-retry');
    assert.equal(FakePool.latest.attempts.get(`${jobId}:1`).status, 'failed');
    assert.equal(FakePool.latest.attempts.get(`${jobId}:2`).status, 'submitted');
    assert.ok(FakePool.latest.events.some(event => event.job_id === jobId && event.event_type === 'provider_queue_retry_scheduled'));
  } finally {
    global.fetch = originalFetch;
    global.setTimeout = originalSetTimeout;
  }
});


test('startup recovery resumes a persisted, provider-confirmed queue-full retry', async () => {
  const pool = FakePool.latest;
  const recoveryId = '00000000-0000-4000-8000-000000000004';
  pool.jobs.set(recoveryId, {
    id: recoveryId, prompt: 'Resume scheduled retry after restart',
    settings: {
      model: 'agnes-test', seconds: 8, aspectRatio: '16:9', videoKey: recoveryId,
      versionId: 'ver-retry', initializedForSubmission: true,
      retryPending: true, retryAfterMs: 0, retryScheduledAt: Date.now() - 1000
    },
    provider: 'agnes', max_attempts: 4, status: 'processing', attempts: 1,
    created_at: new Date(), updated_at: new Date(), started_at: new Date(), completed_at: null,
    provider_job_id: null, result_url: null, error_message: null
  });
  pool.attempts.set(`${recoveryId}:1`, {
    job_id: recoveryId, attempt_number: 1, provider: 'agnes',
    provider_job_id: null, status: 'failed', error_message: 'Provider 503: The queue is full'
  });
  let providerCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    providerCalls += 1;
    return { ok: true, status: 200, text: async () => JSON.stringify({ video_id: 'agnes-recovered-retry' }) };
  };
  try {
    await server.recoverPendingJobs();
    for (let i = 0; i < 50 && pool.jobs.get(recoveryId).status !== 'provider_submitted'; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(providerCalls, 1);
    assert.equal(pool.jobs.get(recoveryId).provider_job_id, 'agnes-recovered-retry');
    assert.equal(pool.attempts.get(`${recoveryId}:1`).status, 'failed');
    assert.equal(pool.attempts.get(`${recoveryId}:2`).status, 'submitted');
  } finally {
    global.fetch = originalFetch;
    server.jobs.delete(recoveryId);
    pool.jobs.delete(recoveryId);
    pool.attempts.delete(`${recoveryId}:1`);
    pool.attempts.delete(`${recoveryId}:2`);
  }
});
