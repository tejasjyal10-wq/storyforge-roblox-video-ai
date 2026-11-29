'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostgresJobBridge } = require('./postgres-job-bridge');

const JOB_ID = '00000000-0000-0000-0000-000000000001';
function makeStore(overrides = {}) {
  const calls = [];
  const row = { id: JOB_ID, status: 'queued', provider: 'agnes', attempts: 0, max_attempts: 4 };
  const store = {
    createJob: async input => { calls.push(['createJob', input]); return { job: { ...row, settings: input.settings }, created: true }; },
    updateJob: async (id, fields) => { calls.push(['updateJob', id, fields]); return { ...row, id, ...fields }; },
    addEvent: async (...args) => { calls.push(['addEvent', ...args]); return { id: 1 }; },
    startAttempt: async (id, n, provider) => { calls.push(['startAttempt', id, n, provider]); return { job_id: id, attempt_number: n, status: 'started' }; },
    finishAttempt: async (id, n, outcome) => { calls.push(['finishAttempt', id, n, outcome]); return { job_id: id, attempt_number: n, status: outcome.status }; },
    ...overrides
  };
  return { store, calls };
}

test('create adopts PostgreSQL UUID and stores job context', async () => {
  const { store, calls } = makeStore();
  const bridge = createPostgresJobBridge(store);
  const job = { jobId: 'temporary', prompt: 'A forest fantasy', status: 'queued', settings: { model: 'm' } };
  await bridge.create(job);
  assert.equal(job.jobId, JOB_ID);
  assert.equal(calls[0][1].prompt, 'A forest fantasy');
  assert.equal(calls[1][0], 'addEvent');
  assert.equal(calls[1][1], JOB_ID);
});

test('sync maps transient states and actual Agnes result fields to DB fields', async () => {
  const { store, calls } = makeStore();
  const bridge = createPostgresJobBridge(store);
  await bridge.sync({
    jobId: JOB_ID, status: 'processing', videoId: 'agnes-42',
    videoUrl: 'https://cdn.example/video.mp4', error: null,
    attempts: 1, maxAttempts: 4, settings: { videoKey: JOB_ID, versionId: 'ver-1' }
  }, 'provider_submitted');
  const fields = calls.find(x => x[0] === 'updateJob')[2];
  assert.equal(fields.status, 'provider_submitted');
  assert.equal(fields.providerJobId, 'agnes-42');
  assert.equal(fields.resultUrl, 'https://cdn.example/video.mp4');
  assert.equal(fields.attempts, 1);
  assert.equal(fields.settings.versionId, 'ver-1');
});

test('sync maps retry_wait into database-supported processing state', async () => {
  const { store, calls } = makeStore();
  await createPostgresJobBridge(store).sync({
    jobId: JOB_ID, status: 'retry_wait', retryCount: 1, attempts: 1
  }, 'retry_wait');
  assert.equal(calls.find(x => x[0] === 'updateJob')[2].status, 'processing');
});

test('attempt methods persist their rows and events', async () => {
  const { store, calls } = makeStore();
  const bridge = createPostgresJobBridge(store);
  await bridge.beginAttempt({ jobId: JOB_ID }, 1);
  await bridge.finishAttempt({ jobId: JOB_ID }, 1, { status: 'submitted', providerJobId: 'agnes-1' });
  assert.equal(calls.filter(x => x[0] === 'addEvent').length, 2);
  assert.equal(calls.find(x => x[0] === 'finishAttempt')[3].status, 'submitted');
});

test('rejects missing IDs and invalid attempt numbers', async () => {
  const { store, calls } = makeStore();
  const bridge = createPostgresJobBridge(store);
  await assert.rejects(() => bridge.sync({}), /Persisted jobId/);
  await assert.rejects(() => bridge.beginAttempt({ jobId: JOB_ID }, 0), /positive integer/);
  assert.equal(calls.length, 0);
});
