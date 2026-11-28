'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostgresJobStore } = require('../core/postgres-job-store');

class FakeDatabase {
  constructor(responses = []) {
    this.responses = [...responses];
    this.calls = [];
  }

  async query(sql, params = []) {
    this.calls.push({ sql, params });
    const response = this.responses.shift();
    if (response instanceof Error) throw response;
    return response || { rows: [] };
  }
}

const sampleJob = {
  id: '0f9f2b1e-7b2a-4c89-94be-6c8bf0e6c72b',
  prompt: 'A test story',
  status: 'queued',
  settings: { seconds: 8 },
  attempts: 0,
  max_attempts: 4
};

test('createJob inserts using the existing schema and returns database UUID', async () => {
  const db = new FakeDatabase([{ rows: [sampleJob] }]);
  const store = createPostgresJobStore(db);
  const result = await store.createJob({
    prompt: ' A test story ',
    settings: { seconds: 8, aspectRatio: '16:9' },
    maxAttempts: 4
  });

  assert.equal(result.created, true);
  assert.equal(result.job.id, sampleJob.id);
  assert.match(db.calls[0].sql, /INSERT INTO sf_jobs/);
  assert.deepEqual(db.calls[0].params, [
    'A test story',
    JSON.stringify({ seconds: 8, aspectRatio: '16:9' }),
    'agnes',
    4,
    null
  ]);
});

test('createJob returns an existing job when an idempotency key conflicts', async () => {
  const db = new FakeDatabase([
    { rows: [] },
    { rows: [{ ...sampleJob, idempotency_key: 'request-123' }] }
  ]);
  const store = createPostgresJobStore(db);
  const result = await store.createJob({ prompt: 'A test story', idempotencyKey: 'request-123' });
  assert.equal(result.created, false);
  assert.equal(result.job.idempotency_key, 'request-123');
  assert.equal(db.calls.length, 2);
  assert.match(db.calls[1].sql, /WHERE idempotency_key = \$1/);
});

test('addEvent stores structured metadata as JSONB', async () => {
  const event = { id: '15', event_type: 'job.created', metadata: { source: 'api' } };
  const db = new FakeDatabase([{ rows: [event] }]);
  const store = createPostgresJobStore(db);
  const result = await store.addEvent(sampleJob.id, 'job.created', 'Created', { source: 'api' });
  assert.equal(result.event_type, 'job.created');
  assert.match(db.calls[0].sql, /INSERT INTO sf_job_events/);
  assert.equal(db.calls[0].params[3], JSON.stringify({ source: 'api' }));
});

test('startAttempt atomically increments the job attempt count and inserts an attempt', async () => {
  const attempt = { job_id: sampleJob.id, attempt_number: 1, status: 'started' };
  const db = new FakeDatabase([{ rows: [attempt] }]);
  const store = createPostgresJobStore(db);
  const result = await store.startAttempt(sampleJob.id, 1, 'agnes');
  assert.equal(result.attempt_number, 1);
  assert.match(db.calls[0].sql, /WITH updated_job AS/);
  assert.match(db.calls[0].sql, /ON CONFLICT \(job_id, attempt_number\) DO NOTHING/);
  assert.deepEqual(db.calls[0].params, [sampleJob.id, 1, 'agnes']);
});

test('startAttempt returns an existing attempt idempotently', async () => {
  const attempt = { job_id: sampleJob.id, attempt_number: 1, status: 'started' };
  const db = new FakeDatabase([
    { rows: [] },
    { rows: [attempt] }
  ]);
  const store = createPostgresJobStore(db);
  const result = await store.startAttempt(sampleJob.id, 1);
  assert.equal(result.attempt_number, 1);
  assert.equal(db.calls.length, 2);
});

test('finishAttempt marks the attempt finished and records provider response/error', async () => {
  const attempt = { attempt_number: 1, status: 'failed', error_message: 'Queue full' };
  const db = new FakeDatabase([{ rows: [attempt] }]);
  const store = createPostgresJobStore(db);
  const result = await store.finishAttempt(sampleJob.id, 1, {
    status: 'failed',
    errorMessage: 'Queue full'
  });
  assert.equal(result.status, 'failed');
  assert.match(db.calls[0].sql, /finished_at = CASE/);
  assert.deepEqual(db.calls[0].params, [sampleJob.id, 1, 'failed', null, 'Queue full']);
});

test('updateJob only updates allow-listed fields and uses parameter values', async () => {
  const updated = { ...sampleJob, status: 'provider_submitted', provider_job_id: 'agnes-1' };
  const db = new FakeDatabase([{ rows: [updated] }]);
  const store = createPostgresJobStore(db);
  const result = await store.updateJob(sampleJob.id, {
    status: 'provider_submitted',
    providerJobId: 'agnes-1'
  });
  assert.equal(result.status, 'provider_submitted');
  assert.deepEqual(db.calls[0].params, ['provider_submitted', 'agnes-1', sampleJob.id]);
  await assert.rejects(
    store.updateJob(sampleJob.id, { prompt: 'overwrite prompt' }),
    /Unsupported job update field/
  );
});

test('getJob reads by UUID using a parameterized query', async () => {
  const db = new FakeDatabase([{ rows: [sampleJob] }]);
  const store = createPostgresJobStore(db);
  const result = await store.getJob(sampleJob.id);
  assert.equal(result.id, sampleJob.id);
  assert.deepEqual(db.calls[0].params, [sampleJob.id]);
  assert.match(db.calls[0].sql, /id = \$1::uuid/);
});

test('validates prompt, attempts, statuses, and metadata input', async () => {
  const db = new FakeDatabase();
  const store = createPostgresJobStore(db);
  await assert.rejects(store.createJob({ prompt: '  ' }), /prompt must be a non-empty string/);
  await assert.rejects(store.createJob({ prompt: 'ok', maxAttempts: 0 }), /maxAttempts must be a positive integer/);
  await assert.rejects(store.addEvent(sampleJob.id, 'event', null, []), /metadata must be a plain object/);
  await assert.rejects(store.finishAttempt(sampleJob.id, 1, { status: 'unknown' }), /Unsupported attempt status/);
  assert.equal(db.calls.length, 0);
});
