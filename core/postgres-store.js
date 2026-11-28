'use strict';

/**
 * Shared PostgreSQL connection pool for StoryForge.
 *
 * This module intentionally does not create or alter tables. Collection 0
 * already has a Neon schema, and persistence queries must match that exact
 * schema before they are added.
 */
function positiveInteger(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new TypeError(`${name} must be a positive integer.`);
  }
  return parsed;
}

function createPostgresStore(options = {}) {
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;
  if (typeof connectionString !== 'string' || !connectionString.trim()) {
    return Object.freeze({
      configured: false,
      async query() {
        const error = new Error('DATABASE_URL is not configured.');
        error.code = 'DATABASE_NOT_CONFIGURED';
        throw error;
      },
      async ping() {
        const error = new Error('DATABASE_URL is not configured.');
        error.code = 'DATABASE_NOT_CONFIGURED';
        throw error;
      },
      async close() {}
    });
  }

  const Pool = options.Pool || require('pg').Pool;
  const max = positiveInteger(options.max ?? process.env.PG_POOL_MAX, 5, 'PG_POOL_MAX');
  const connectionTimeoutMillis = positiveInteger(
    options.connectionTimeoutMillis ?? process.env.PG_CONNECTION_TIMEOUT_MS,
    10000,
    'PG_CONNECTION_TIMEOUT_MS'
  );
  const idleTimeoutMillis = positiveInteger(
    options.idleTimeoutMillis ?? process.env.PG_IDLE_TIMEOUT_MS,
    30000,
    'PG_IDLE_TIMEOUT_MS'
  );

  const pool = new Pool({
    connectionString: connectionString.trim(),
    max,
    connectionTimeoutMillis,
    idleTimeoutMillis,
    keepAlive: true,
    application_name: 'storyforge-api'
  });

  // Idle client errors are handled so an unexpected socket failure does not
  // become an unhandled EventEmitter error. Never log connection strings.
  if (typeof pool.on === 'function') {
    pool.on('error', error => {
      const code = error && typeof error.code === 'string' ? error.code : 'UNKNOWN';
      console.error(`[StoryForge] PostgreSQL idle client error (${code}).`);
    });
  }

  let closed = false;

  return Object.freeze({
    configured: true,

    query(sql, params = []) {
      if (closed) {
        const error = new Error('PostgreSQL pool is closed.');
        error.code = 'DATABASE_POOL_CLOSED';
        return Promise.reject(error);
      }
      if (typeof sql !== 'string' || !sql.trim()) {
        return Promise.reject(new TypeError('A non-empty SQL query is required.'));
      }
      if (!Array.isArray(params)) {
        return Promise.reject(new TypeError('SQL query parameters must be an array.'));
      }
      return pool.query(sql, params);
    },

    async ping() {
      if (closed) {
        const error = new Error('PostgreSQL pool is closed.');
        error.code = 'DATABASE_POOL_CLOSED';
        throw error;
      }
      const startedAt = Date.now();
      await pool.query('SELECT 1 AS ok');
      return { connected: true, latencyMs: Date.now() - startedAt };
    },

    async close() {
      if (closed) return;
      closed = true;
      await pool.end();
    }
  });
}

module.exports = { createPostgresStore };
