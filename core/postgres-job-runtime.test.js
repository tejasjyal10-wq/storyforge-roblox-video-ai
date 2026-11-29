'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostgresJobRuntime, createOptionalPostgresJobRuntime } = require('./postgres-job-runtime');


const mockStoreFactory = pool => ({ getJob: async id => ({ id }), createJob: async input => input, updateJob: async () => ({}), addEvent: async () => ({}), startAttempt: async () => ({}), finishAttempt: async () => ({}) });
const mockBridgeFactory = store => ({ create: async (job, options) => ({ ...job, options }), sync: async (job) => job, beginAttempt: async (job, n, provider) => ({ job, n, provider }), finishAttempt: async (job, n, outcome) => ({ job, n, outcome }) });
const runtimeFactories = { storeFactory: mockStoreFactory, bridgeFactory: mockBridgeFactory };

class MockPool {
  constructor(options) { this.options = options; this.calls = []; this.ended = false; MockPool.latest = this; }
  async query(sql, params = []) { this.calls.push({ sql, params }); return { rows: [{ ok: 1 }] }; }
  async end() { this.ended = true; }
}


test('runtime validates constructor and connection string', () => {
  assert.throws(() => createPostgresJobRuntime({ connectionString: 'postgres://x' }), /Pool constructor/);
  assert.throws(() => createPostgresJobRuntime({ Pool: MockPool, connectionString: ' ' }), /connectionString/);
});

test('runtime creates pool with safe defaults and can health-check', async () => {
  const runtime = createPostgresJobRuntime({ Pool: MockPool, connectionString: 'postgres://test', ...runtimeFactories });
  assert.equal(MockPool.latest.options.max, 5);
  assert.equal(MockPool.latest.options.connectionTimeoutMillis, 10000);
  assert.deepEqual(await runtime.health(), { ok: true, status: 'connected' });
  await runtime.close();
  assert.equal(MockPool.latest.ended, true);
  assert.deepEqual(await runtime.health(), { ok: false, status: 'closed' });
});

test('runtime health reports database failures without throwing', async () => {
  class BadPool extends MockPool { async query() { throw new Error('connection refused'); } }
  const runtime = createPostgresJobRuntime({ Pool: BadPool, connectionString: 'postgres://test', ...runtimeFactories });
  assert.deepEqual(await runtime.health(), { ok: false, status: 'unavailable', error: 'connection refused' });
  await runtime.close();
});

test('optional runtime is disabled without DATABASE_URL', () => {
  assert.equal(createOptionalPostgresJobRuntime({ Pool: MockPool, env: {} }), null);
});

test('optional runtime activates when DATABASE_URL exists', async () => {
  const runtime = createOptionalPostgresJobRuntime({ Pool: MockPool, env: { DATABASE_URL: 'postgres://test' }, ...runtimeFactories });
  assert.ok(runtime);
  await runtime.close();
});

test('runtime methods reject use after close', async () => {
  const runtime = createPostgresJobRuntime({ Pool: MockPool, connectionString: 'postgres://test', ...runtimeFactories });
  await runtime.close();
  await assert.rejects(runtime.getJob('abc'), /closed/);
  await assert.rejects(runtime.syncJob({ jobId: 'abc' }), /closed/);
  await assert.rejects(runtime.startAttempt({ jobId: 'abc' }, 1), /closed/);
  await assert.rejects(runtime.finishAttempt({ jobId: 'abc' }, 1, {}), /closed/);
  await assert.rejects(runtime.createPersistedJob({ prompt: 'x' }), /closed/);
});
