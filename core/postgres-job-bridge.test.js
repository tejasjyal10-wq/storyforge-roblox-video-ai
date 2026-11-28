'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostgresJobBridge } = require('./postgres-job-bridge');

const persistedJob = {
  id: '00000000-0000-0000-0000-000000000001',
  status: 'queued',
  provider: 'agnes',
  attempts: 0
};

function makeStore(overrides = {}) {
  const calls = [];
  const store = {
    createJob: async input => {
      calls.push(['createJob', input]);
      return { job: { ...persistedJob }, created: true };
    },
    updateJob: async (id, fields) => {
      calls.push(['updateJob', id, fields]);
      return { ...persistedJob, id, ...fields };
    },
    addEvent: async (...args) => {
      calls.push(['addEvent', ...args]);
      return { id: 1 };
    },
    startAttempt: async (id, number, provider) => {
      calls.push(['startAttempt', id, number, provider]);
      return { id: 'attempt-row', job_id: id, attempt_number: number, provider, status: 'started' };
    },
    finishAttempt: async (id, number, outcome) => {
      calls.push(['finishAttempt', id, number, outcome]);
      return { job_id: id, attempt_number: number, status: outcome.status };
    },
    ...overrides
  };
  return { store, calls };
}

test('create unwraps the repository { job, created } result and adopts its UUID', async () => {
  const { store, calls } = makeStore();
  const bridge = createPostgresJobBridge(store);
  const job = { jobId: 'old-custom-id', idea: 'A forest fantasy' };
  const row = await bridge.create(job);

  assert.equal(row.id, persistedJob.id);
  assert.equal(job.jobId, persistedJob.id);
  assert.equal(job.status, 'queued');
  assert.equal(calls[0][0], 'createJob');
  assert.equal(calls[1][0], 'addEvent');
  assert.equal(calls[1][1], persistedJob.id);
  assert.equal(calls[0][1].prompt, 'A forest fantasy');
});

test('create does not duplicate job_created event for an idempotent existing job', async () => {
  const { store, calls } = makeStore({
    createJob: async () => ({ job: { ...persistedJob }, created: false })
  });
  const bridge = createPostgresJobBridge(store);
  await bridge.create({ idea: 'Same request' });
  assert.equal(calls.filter(call => call[0] === 'addEvent').length, 0);
});

test('sync maps supported job fields and writes a lifecycle event', async () => {
  const { store, calls } = makeStore();
  const bridge = createPostgresJobBridge(store);
  const job = {
    jobId: persistedJob.id,
    status: 'provider_submitted',
    provider: 'agnes',
    providerJobId: 'provider-xyz',
    attempts: 1
  };
  const row = await bridge.sync(job, 'provider_submitted', 'Sent to provider');
  const update = calls.find(call => call[0] === 'updateJob');
  assert.equal(update[1], persistedJob.id);
  assert.equal(update[2].status, 'provider_submitted');
  assert.equal(update[2].providerJobId, 'provider-xyz');
  assert.equal(update[2].attempts, 1);
  assert.equal(row.status, 'provider_submitted');
});

test('beginAttempt passes job UUID, attempt number, and provider to store', async () => {
  const { store, calls } = makeStore();
  const bridge = createPostgresJobBridge(store);
  const job = { jobId: persistedJob.id };
  const attempt = await bridge.beginAttempt(job, 2, 'agnes');
  const call = calls.find(item => item[0] === 'startAttempt');
  assert.deepEqual(call, ['startAttempt', persistedJob.id, 2, 'agnes']);
  assert.equal(attempt.attempt_number, 2);
});

test('finishAttempt passes job UUID and attempt number to store', async () => {
  const { store, calls } = makeStore();
  const bridge = createPostgresJobBridge(store);
  const job = { jobId: persistedJob.id };
  const outcome = { status: 'completed', providerJobId: 'provider-xyz' };
  const result = await bridge.finishAttempt(job, 2, outcome);
  const call = calls.find(item => item[0] === 'finishAttempt');
  assert.deepEqual(call, ['finishAttempt', persistedJob.id, 2, outcome]);
  assert.equal(result.status, 'completed');
});

test('rejects missing persisted IDs and invalid attempt numbers', async () => {
  const { store, calls } = makeStore();
  const bridge = createPostgresJobBridge(store);
  await assert.rejects(() => bridge.sync({}), /Persisted jobId/);
  await assert.rejects(() => bridge.beginAttempt({ jobId: persistedJob.id }, 0), /positive integer/);
  await assert.rejects(() => bridge.finishAttempt({ jobId: persistedJob.id }, 'attempt-id'), /positive integer/);
  assert.equal(calls.length, 0);
});
