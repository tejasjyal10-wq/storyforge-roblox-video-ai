'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostgresJobRuntime, createOptionalPostgresJobRuntime } = require('./postgres-job-runtime');

class MockPool {
  constructor(options) { this.options = options; this.calls = []; this.ended = false; MockPool.latest = this; }
  async query(sql, params = []) { this.calls.push({ sql, params }); return { rows: [{ ok: 1 }] }; }
  async end() { this.ended = true; }
}
const storeFactory = database => ({
  getJob: async id => ({ id }),
  listRecoverableJobs: async limit => [{ id: 'job', limit }],
  createJob: async input => input, updateJob: async () => ({}),
  addEvent: async () => ({}), startAttempt: async () => ({}), finishAttempt: async () => ({})
});
const bridgeFactory = store => ({
  create: async job => job, sync: async job => job,
  beginAttempt: async (job, number) => ({ job, number }),
  finishAttempt: async (job, number, outcome) => ({ job, number, outcome })
});
const factories = { storeFactory, bridgeFactory };

test('validates connection prerequisites', () => {
  assert.throws(() => createPostgresJobRuntime({ connectionString: 'postgres://x' }), /Pool constructor/);
  assert.throws(() => createPostgresJobRuntime({ Pool: MockPool, connectionString: ' ' }), /connectionString/);
});

test('health checks and closes a directly owned pool', async () => {
  const runtime = createPostgresJobRuntime({ Pool: MockPool, connectionString: 'postgres://test', ...factories });
  assert.equal((await runtime.health()).ok, true);
  assert.match(MockPool.latest.calls[0].sql, /SELECT 1/);
  await runtime.close();
  assert.equal(MockPool.latest.ended, true);
  assert.equal((await runtime.health()).status, 'closed');
});

test('exposes persisted job lookup and bounded recovery listing', async () => {
  const runtime = createPostgresJobRuntime({ Pool: MockPool, connectionString: 'postgres://test', ...factories });
  assert.equal((await runtime.getJob('id')).id, 'id');
  assert.equal((await runtime.listRecoverableJobs(25))[0].limit, 25);
  await runtime.close();
});

test('reuses the shared PostgreSQL wrapper instead of opening a second pool', async () => {
  const calls = [];
  let closed = false;
  const database = {
    configured: true,
    async query(sql) { calls.push(sql); return { rows: [{ ok: 1 }] }; },
    async close() { closed = true; }
  };
  const runtime = createOptionalPostgresJobRuntime({ database, ...factories });
  assert.ok(runtime);
  assert.equal((await runtime.health()).ok, true);
  assert.match(calls[0], /SELECT 1/);
  await runtime.close();
  assert.equal(closed, true);
  assert.equal(createOptionalPostgresJobRuntime({ database: { configured: false } }), null);
});

test('refuses database operations after closure', async () => {
  const runtime = createPostgresJobRuntime({ Pool: MockPool, connectionString: 'postgres://test', ...factories });
  await runtime.close();
  await assert.rejects(runtime.getJob('id'), /closed/);
  await assert.rejects(runtime.listRecoverableJobs(), /closed/);
});
