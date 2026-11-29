'use strict';


/**
 * PostgreSQL runtime wiring for StoryForge's existing job store + bridge.
 * Does not create or alter schema. DATABASE_URL is required to instantiate.
 */
function createPostgresJobRuntime({ Pool, connectionString, poolOptions = {}, storeFactory, bridgeFactory } = {}) {
  if (typeof Pool !== 'function') throw new TypeError('A pg Pool constructor is required.');
  if (typeof connectionString !== 'string' || !connectionString.trim()) {
    throw new TypeError('connectionString must be a non-empty string.');
  }
  const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...poolOptions
  });
  const makeStore = storeFactory || require('./postgres-job-store').createPostgresJobStore;
  const makeBridge = bridgeFactory || require('./postgres-job-bridge').createPostgresJobBridge;
  const store = makeStore(pool);
  const bridge = makeBridge(store);
  let closed = false;

  async function health() {
    if (closed) return { ok: false, status: 'closed' };
    try {
      const result = await pool.query('SELECT 1 AS ok');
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

  async function close() {
    if (closed) return;
    closed = true;
    await pool.end();
  }

  return Object.freeze({ pool, store, bridge, health, createPersistedJob, syncJob, startAttempt, finishAttempt, getJob, close });
}


function createOptionalPostgresJobRuntime({ Pool, env = process.env, poolOptions = {}, storeFactory, bridgeFactory } = {}) {
  const connectionString = env.DATABASE_URL;
  if (!connectionString || !connectionString.trim()) return null;
  return createPostgresJobRuntime({ Pool, connectionString, poolOptions, storeFactory, bridgeFactory });
}


module.exports = { createPostgresJobRuntime, createOptionalPostgresJobRuntime };
