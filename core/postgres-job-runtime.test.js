'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostgresJobRuntime, createOptionalPostgresJobRuntime } = require('./postgres-job-runtime');

class MockPool {
  constructor(options) { this.options = options; this.calls = []; this.ended = false; MockPool.latest = this; }
  async query(sql, params = []) { this.calls.push({ sql, params }); return { rows: [{ ok: 1 }] }; }
  async end() { this.ended = true; }
}
const fakeStoreFactory = pool => ({
  getJob: async id => ({ id }),
  listRecoverableJobs: async limit => [{ id: 'j', limit }],
  createJob: async input => input, updateJob: async () => ({}),
  addEvent: async () => ({}), startAttempt: async () => ({}), finishAttempt: async () => ({})
});
const fakeBridgeFactory = store => ({
  create: async job => job, sync: async job => job,
  beginAttempt: async (job, n) => ({ job, n }),
  finishAttempt: async (job, n, outcome) => ({ job, n, outcome })
});
const deps = { storeFactory: fakeStoreFactory, bridgeFactory: fakeBridgeFactory };

test('validates Pool and connection string', () => {
  assert.throws(() => createPostgresJobRuntime({ connectionString: 'postgres://x' }), /Pool constructor/);
  assert.throws(() => createPostgresJobRuntime({ Pool: MockPool, connectionString: ' ' }), /connectionString/);
});

test('health uses SELECT 1 and closes the pool', async () => {
  const runtime = createPostgresJobRuntime({ Pool: MockPool, connectionString: 'postgres://test', ...deps });
  assert.equal((await runtime.health()).ok, true);
  assert.match(MockPool.latest.calls[0].sql, /SELECT 1/);
  await runtime.close();
  assert.equal(MockPool.latest.ended, true);
  assert.equal((await runtime.health()).status, 'closed');
});

test('exposes job lookup and pending job recovery methods', async () => {
  const runtime = createPostgresJobRuntime({ Pool: MockPool, connectionString: 'postgres://test', ...deps });
  assert.equal((await runtime.getJob('one')).id, 'one');
  assert.equal((await runtime.listRecoverableJobs(10))[0].limit, 10);
  await runtime.close();
});

test('optional runtime is disabled without DATABASE_URL and enabled when configured', async () => {
  assert.equal(createOptionalPostgresJobRuntime({ Pool: MockPool, env: {} }), null);
  const runtime = createOptionalPostgresJobRuntime({
    Pool: MockPool, env: { DATABASE_URL: 'postgres://test' }, ...deps
  });
  assert.ok(runtime);
  await runtime.close();
});

test('rejects all data operations after close', async () => {
  const runtime = createPostgresJobRuntime({ Pool: MockPool, connectionString: 'postgres://test', ...deps });
  await runtime.close();
  await assert.rejects(runtime.getJob('id'), /closed/);
  await assert.rejects(runtime.listRecoverableJobs(), /closed/);
  await assert.rejects(runtime.syncJob({ jobId: 'id' }), /closed/);
});


test('optional runtime reuses the repository shared PostgreSQL store and closes it', async () => {
  const calls = [];
  let closed = false;
  const sharedDatabase = {
    configured: true,
    async query(sql) { calls.push(sql); return { rows: [{ ok: 1 }] }; },
    async close() { closed = true; }
  };
  const runtime = createOptionalPostgresJobRuntime({ database: sharedDatabase, ...deps });
  assert.ok(runtime);
  assert.equal((await runtime.health()).ok, true);
  assert.match(calls[0], /SELECT 1/);
  await runtime.close();
  assert.equal(closed, true);
  assert.equal(createOptionalPostgresJobRuntime({ database: { configured: false } }), null);
});
