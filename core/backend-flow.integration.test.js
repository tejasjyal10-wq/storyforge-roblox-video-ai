'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
const JOB_ID = '00000000-0000-4000-8000-000000000001';

class FakePool {
  constructor(options) { this.options = options; this.jobs = new Map(); this.attempts = new Map(); this.events = []; FakePool.latest = this; }
  on() {}
  async end() {}
  async query(sql, params = []) {
    if (/SELECT 1 AS ok/.test(sql)) return { rows: [{ ok: 1 }] };
    if (/INSERT INTO sf_jobs/.test(sql)) {
      const row = { id: JOB_ID, prompt: params[0], settings: JSON.parse(params[1]), provider: params[2], max_attempts: params[3], idempotency_key: params[4], status: 'queued', attempts: 0, created_at: new Date(), updated_at: new Date(), started_at: null, completed_at: null, provider_job_id: null, result_url: null, error_message: null };
      this.jobs.set(JOB_ID, row); return { rows: [{ ...row }] };
    }
    if (/INSERT INTO sf_job_events/.test(sql)) {
      const event = { id: this.events.length + 1, job_id: params[0], event_type: params[1], message: params[2], metadata: JSON.parse(params[3]), created_at: new Date() };
      this.events.push(event); return { rows: [event] };
    }
    if (/WITH updated_job AS/.test(sql)) {
      const row = this.jobs.get(params[0]); if (!row || params[1] > row.max_attempts) return { rows: [] };
      row.attempts = Math.max(row.attempts, params[1]); row.status = 'processing'; row.started_at = row.started_at || new Date();
      const attempt = { job_id: params[0], attempt_number: params[1], provider: params[2], provider_job_id: null, status: 'started', error_message: null, started_at: new Date() };
      this.attempts.set(`${params[0]}:${params[1]}`, attempt); return { rows: [{ ...attempt }] };
    }
    if (/UPDATE sf_generation_attempts/.test(sql)) {
      const attempt = this.attempts.get(`${params[0]}:${params[1]}`); if (!attempt) return { rows: [] };
      attempt.status = params[2]; attempt.provider_job_id = params[3] || attempt.provider_job_id; attempt.error_message = params[4]; attempt.finished_at = new Date();
      return { rows: [{ ...attempt }] };
    }
    if (/UPDATE sf_jobs/.test(sql)) {
      const id = params[params.length - 1]; const row = this.jobs.get(id); if (!row) return { rows: [] };
      const assignments = sql.match(/SET ([\s\S]*?), updated_at = now\(\)/)?.[1] || '';
      const columns = { status: 'status', provider: 'provider', provider_job_id: 'provider_job_id', result_url: 'result_url', error_message: 'error_message', attempts: 'attempts', max_attempts: 'max_attempts', started_at: 'started_at', completed_at: 'completed_at', settings: 'settings' };
      for (const part of assignments.split(',')) {
        const match = part.trim().match(/^([a-z_]+)\s*=\s*\$(\d+)/); if (!match) continue;
        const column = match[1]; let value = params[Number(match[2]) - 1];
        if (column === 'settings' && typeof value === 'string') value = JSON.parse(value);
        row[columns[column] || column] = value;
      }
      row.updated_at = new Date(); return { rows: [{ ...row }] };
    }
    throw new Error(`Unexpected SQL in FakePool: ${sql}`);
  }
}
function makeExpress() {
  const routes = [];
  const app = { routes, use() {}, get(route, handler) { routes.push({ method: 'get', route, handler }); }, post(route, handler) { routes.push({ method: 'post', route, handler }); }, listen() { throw new Error('listen must not be called by tests'); } };
  const express = () => app;
  express.json = () => (_req, _res, next) => next && next();
  express.static = () => (_req, _res, next) => next && next();
  express.Router = () => ({ use() {}, get() {}, post() {}, delete() {} });
  express.app = app; return express;
}
function captureResponse() { return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; }, sendStatus(code) { this.statusCode = code; return this; } }; }

test('generation persists job and attempt, submits to Agnes, then persists completed video URL', async () => {
  const expressStub = makeExpress();
  const oldDb = process.env.DATABASE_URL; const oldKey = process.env.AGNES_API_KEY; const originalFetch = global.fetch;
  process.env.DATABASE_URL = 'postgres://mock/storyforge'; process.env.AGNES_API_KEY = 'mock-provider-key';
  Module._load = function(request, parent, isMain) {
    if (request === 'express') return expressStub;
    if (request === 'pg') return { Pool: FakePool };
    return originalLoad.call(this, request, parent, isMain);
  };
  const serverPath = require.resolve('../server'); delete require.cache[serverPath];
  let server;
  try {
    server = require('../server');
    let providerCalls = 0;
    global.fetch = async url => {
      providerCalls += 1;
      if (String(url).includes('/v1/videos')) return { ok: true, status: 200, text: async () => JSON.stringify({ video_id: 'agnes-mock-123' }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'completed', url: 'https://cdn.example.test/storyforge-output.mp4' }) };
    };
    const postGenerate = expressStub.app.routes.find(r => r.method === 'post' && r.route === '/api/generate')?.handler;
    assert.equal(typeof postGenerate, 'function');
    const createResponse = captureResponse();
    await postGenerate({ body: { prompt: 'A short fantasy story', seconds: 8, aspect_ratio: '16:9' }, ip: 'mock-ip', socket: { remoteAddress: 'mock-ip' } }, createResponse);
    assert.equal(createResponse.statusCode, 200); assert.equal(createResponse.body.jobId, JOB_ID);
    const pool = FakePool.latest;
    for (let i = 0; i < 50 && pool.jobs.get(JOB_ID)?.status !== 'provider_submitted'; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(providerCalls, 1); assert.equal(pool.jobs.get(JOB_ID).status, 'provider_submitted');
    assert.equal(pool.jobs.get(JOB_ID).provider_job_id, 'agnes-mock-123');
    assert.equal(pool.attempts.get(`${JOB_ID}:1`).status, 'submitted');
    const getStatus = expressStub.app.routes.find(r => r.method === 'get' && r.route === '/api/jobs/:jobId')?.handler;
    const statusResponse = captureResponse();
    await getStatus({ params: { jobId: JOB_ID } }, statusResponse);
    assert.equal(statusResponse.body.status, 'completed');
    assert.equal(statusResponse.body.videoUrl, 'https://cdn.example.test/storyforge-output.mp4');
    assert.equal(pool.jobs.get(JOB_ID).status, 'completed');
    assert.equal(pool.jobs.get(JOB_ID).result_url, 'https://cdn.example.test/storyforge-output.mp4');
    assert.equal(pool.attempts.get(`${JOB_ID}:1`).status, 'completed');
  } finally {
    global.fetch = originalFetch; Module._load = originalLoad;
    if (server?.postgresRuntime) await server.postgresRuntime.close().catch(() => {});
    delete require.cache[serverPath];
    if (oldDb === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = oldDb;
    if (oldKey === undefined) delete process.env.AGNES_API_KEY; else process.env.AGNES_API_KEY = oldKey;
  }
});
