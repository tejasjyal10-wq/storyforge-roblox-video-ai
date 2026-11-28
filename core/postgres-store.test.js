'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createPostgresStore } = require('./postgres-store');

class FakePool extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.calls = [];
    this.ended = false;
  }

  async query(sql, params) {
    this.calls.push({ sql, params });
    return { rows: [{ ok: 1 }] };
  }

  async end() {
    this.ended = true;
  }
}

test('returns a disabled store when DATABASE_URL is absent', async () => {
  const store = createPostgresStore({ connectionString: '' });
  assert.equal(store.configured, false);
  await assert.rejects(store.ping(), { code: 'DATABASE_NOT_CONFIGURED' });
  await assert.rejects(store.query('SELECT 1'), { code: 'DATABASE_NOT_CONFIGURED' });
  await store.close();
});

test('creates a bounded pool using the supplied connection string', async () => {
  let pool;
  class CapturingPool extends FakePool {
    constructor(config) {
      super(config);
      pool = this;
    }
  }

  const store = createPostgresStore({
    connectionString: 'postgresql://storyforge:secret@example.test/storyforge',
    Pool: CapturingPool,
    max: 4,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 20000
  });

  assert.equal(store.configured, true);
  assert.equal(pool.config.max, 4);
  assert.equal(pool.config.connectionTimeoutMillis, 5000);
  assert.equal(pool.config.idleTimeoutMillis, 20000);
  assert.equal(pool.config.keepAlive, true);
  assert.equal(pool.config.application_name, 'storyforge-api');
  assert.match(pool.config.connectionString, /^postgresql:\/\//);
  await store.close();
});

test('ping performs a lightweight SELECT 1 and reports latency', async () => {
  let pool;
  class CapturingPool extends FakePool {
    constructor(config) {
      super(config);
      pool = this;
    }
  }

  const store = createPostgresStore({ connectionString: 'postgresql://example', Pool: CapturingPool });
  const result = await store.ping();
  assert.equal(result.connected, true);
  assert.equal(typeof result.latencyMs, 'number');
  assert.deepEqual(pool.calls[0], { sql: 'SELECT 1 AS ok', params: undefined });
  await store.close();
});

test('query passes SQL and parameters to the pool', async () => {
  let pool;
  class CapturingPool extends FakePool {
    constructor(config) {
      super(config);
      pool = this;
    }
  }

  const store = createPostgresStore({ connectionString: 'postgresql://example', Pool: CapturingPool });
  await store.query('SELECT $1::text AS value', ['hello']);
  assert.deepEqual(pool.calls[0], { sql: 'SELECT $1::text AS value', params: ['hello'] });
  await store.close();
});

test('validates SQL inputs and rejects use after close', async () => {
  let pool;
  class CapturingPool extends FakePool {
    constructor(config) {
      super(config);
      pool = this;
    }
  }

  const store = createPostgresStore({ connectionString: 'postgresql://example', Pool: CapturingPool });
  await assert.rejects(store.query('   '), /non-empty SQL query/);
  await assert.rejects(store.query('SELECT $1', 'not-an-array'), /parameters must be an array/);
  await store.close();
  await store.close();
  assert.equal(pool.ended, true);
  await assert.rejects(store.query('SELECT 1'), { code: 'DATABASE_POOL_CLOSED' });
  await assert.rejects(store.ping(), { code: 'DATABASE_POOL_CLOSED' });
});

test('rejects invalid pool configuration values', () => {
  class NoopPool extends FakePool {}
  assert.throws(
    () => createPostgresStore({ connectionString: 'postgresql://example', Pool: NoopPool, max: 0 }),
    /PG_POOL_MAX must be a positive integer/
  );
});
