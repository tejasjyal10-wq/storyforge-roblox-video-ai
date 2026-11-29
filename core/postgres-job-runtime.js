'use strict';

/** PostgreSQL runtime wiring for StoryForge's existing Neon job tables. */
function createPostgresJobRuntime({
  Pool, connectionString, database, poolOptions = {}, storeFactory, bridgeFactory
} = {}) {
  let pool = null;
  let databaseClient = database || null;

  if (databaseClient) {
    if (typeof databaseClient.query !== 'function') {
      throw new TypeError('database must expose a query(sql, params) method.');
    }
  } else {
    if (typeof Pool !== 'function') throw new TypeError('A pg Pool constructor is required.');
    if (typeof connectionString !== 'string' || !connectionString.trim()) {
      throw new TypeError('connectionString must be a non-empty string.');
    }
    pool = new Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ...poolOptions
    });
    databaseClient = pool;
  }

  const makeStore = storeFactory || require('./postgres-job-store').createPostgresJobStore;
  const makeBridge = bridgeFactory || require('./postgres-job-bridge').createPostgresJobBridge;
  const store = makeStore(databaseClient);
  const bridge = makeBridge(store);
  let closed = false;

  async function health() {
    if (closed) return { ok: false, status: 'closed' };
    try {
      const result = await databaseClient.query('SELECT 1 AS ok');
      return { ok: result.rows?.[0]?.ok === 1, status: 'connected' };
    } catch (error) {
      return { ok: false, status: 'unavailable', error: error.message };
    }
  }
  async function createPersistedJob(job, options = {}) {
    if (closed) throw new Error('PostgreSQL runtime is closed.');
    return bridge.create(job, options);
  }
  async function syncJob(job, eventType, message, metadata) {
    if (closed) throw new Error('PostgreSQL runtime is closed.');
    return bridge.sync(job, eventType, message, metadata);
  }
  async function startAttempt(job, attemptNumber, provider) {
    if (closed) throw new Error('PostgreSQL runtime is closed.');
    return bridge.beginAttempt(job, attemptNumber, provider);
  }
  async function finishAttempt(job, attemptNumber, outcome) {
    if (closed) throw new Error('PostgreSQL runtime is closed.');
    return bridge.finishAttempt(job, attemptNumber, outcome);
  }
  async function getJob(jobId) {
    if (closed) throw new Error('PostgreSQL runtime is closed.');
    return store.getJob(jobId);
  }
  async function listRecoverableJobs(limit = 100) {
    if (closed) throw new Error('PostgreSQL runtime is closed.');
    if (typeof store.listRecoverableJobs !== 'function') return [];
    return store.listRecoverableJobs(limit);
  }
  async function close() {
    if (closed) return;
    closed = true;
    if (databaseClient && typeof databaseClient.close === 'function') {
      await databaseClient.close();
    } else if (pool && typeof pool.end === 'function') {
      await pool.end();
    }
  }
  return Object.freeze({
    pool: pool || databaseClient, database: databaseClient, store, bridge, health,
    createPersistedJob, syncJob, startAttempt, finishAttempt,
    getJob, listRecoverableJobs, close
  });
}

function createOptionalPostgresJobRuntime({
  Pool, env = process.env, database, poolOptions = {}, storeFactory, bridgeFactory
} = {}) {
  if (database) {
    if (database.configured === false) return null;
    return createPostgresJobRuntime({ database, poolOptions, storeFactory, bridgeFactory });
  }
  const connectionString = env.DATABASE_URL;
  if (typeof connectionString !== 'string' || !connectionString.trim()) return null;
  return createPostgresJobRuntime({ Pool, connectionString, poolOptions, storeFactory, bridgeFactory });
}

module.exports = { createPostgresJobRuntime, createOptionalPostgresJobRuntime };
