'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostgresJobStore } = require('./postgres-job-store');

class FakeDatabase {
  constructor(responses = []) { this.responses = [...responses]; this.calls = []; }
  async query(sql, params = []) {
    this.calls.push({ sql, params });
    const response = this.responses.shift();
    if (response instanceof Error) throw response;
    return response || { rows: [] };
  }
}
const JOB_ID = '0f9f2b1e-7b2a-4c89-94be-6c8bf0e6c72b';
const sampleJob = { id: JOB_ID, prompt: 'A test story', status: 'queued', settings: { seconds: 8 }, attempts: 0, max_attempts: 4 };

test('creates jobs using the existing table and parameterized values', async () => {
  const database = new FakeDatabase([{ rows: [sampleJob] }]);
  const result = await createPostgresJobStore(database).createJob({ prompt: ' A test story ', settings: { seconds: 8 } });
  assert.equal(result.created, true);
  assert.equal(result.job.id, JOB_ID);
  assert.match(database.calls[0].sql, /INSERT INTO sf_jobs/);
  assert.deepEqual(database.calls[0].params, ['A test story', JSON.stringify({ seconds: 8 }), 'agnes', 4, null]);
});

test('returns an existing job after an idempotency conflict', async () => {
  const database = new FakeDatabase([{ rows: [] }, { rows: [{ ...sampleJob, idempotency_key: 'request-1' }] }]);
  const result = await createPostgresJobStore(database).createJob({ prompt: 'A story', idempotencyKey: 'request-1' });
  assert.equal(result.created, false);
  assert.equal(result.job.id, JOB_ID);
  assert.equal(database.calls.length, 2);
});

test('lists only active jobs with a bounded page size', async () => {
  const database = new FakeDatabase([{ rows: [sampleJob] }]);
  const rows = await createPostgresJobStore(database).listRecoverableJobs(25);
  assert.equal(rows.length, 1);
  assert.match(database.calls[0].sql, /queued.*processing.*provider_submitted/s);
  assert.deepEqual(database.calls[0].params, [25]);
  await assert.rejects(() => createPostgresJobStore(new FakeDatabase()).listRecoverableJobs(501), /between 1 and 500/);
});

test('records events and structured metadata as JSONB', async () => {
  const database = new FakeDatabase([{ rows: [{ id: 1, event_type: 'job_created' }] }]);
  const event = await createPostgresJobStore(database).addEvent(JOB_ID, 'job_created', 'Created', { source: 'api' });
  assert.equal(event.event_type, 'job_created');
  assert.deepEqual(database.calls[0].params, [JOB_ID, 'job_created', 'Created', JSON.stringify({ source: 'api' })]);
});

test('starts attempts atomically and records provider outcomes', async () => {
  const attempt = { job_id: JOB_ID, attempt_number: 1, status: 'started' };
  const database = new FakeDatabase([{ rows: [attempt] }, { rows: [{ ...attempt, status: 'submitted' }] }]);
  const store = createPostgresJobStore(database);
  assert.equal((await store.startAttempt(JOB_ID, 1, 'agnes')).status, 'started');
  assert.match(database.calls[0].sql, /WITH updated_job AS/);
  const result = await store.finishAttempt(JOB_ID, 1, { status: 'submitted', providerJobId: 'agnes-1' });
  assert.equal(result.status, 'submitted');
  assert.deepEqual(database.calls[1].params, [JOB_ID, 1, 'submitted', 'agnes-1', null]);
});

test('updates only allow-listed columns and reads effective provider IDs', async () => {
  const database = new FakeDatabase([{ rows: [{ ...sampleJob, status: 'provider_submitted' }] }, { rows: [sampleJob] }]);
  const store = createPostgresJobStore(database);
  const updated = await store.updateJob(JOB_ID, { status: 'provider_submitted', providerJobId: 'agnes-1' });
  assert.equal(updated.status, 'provider_submitted');
  assert.deepEqual(database.calls[0].params, ['provider_submitted', 'agnes-1', JOB_ID]);
  const loaded = await store.getJob(JOB_ID);
  assert.equal(loaded.id, JOB_ID);
  assert.match(database.calls[1].sql, /LEFT JOIN LATERAL/);
  await assert.rejects(store.updateJob(JOB_ID, { prompt: 'not allowed' }), /Unsupported job update field/);
});

test('rejects malformed writes before issuing SQL', async () => {
  const database = new FakeDatabase();
  const store = createPostgresJobStore(database);
  await assert.rejects(store.createJob({ prompt: ' ' }), /prompt/);
  await assert.rejects(store.createJob({ prompt: 'ok', maxAttempts: 0 }), /maxAttempts/);
  await assert.rejects(store.addEvent(JOB_ID, 'event', null, []), /metadata/);
  await assert.rejects(store.finishAttempt(JOB_ID, 1, { status: 'unknown' }), /Unsupported attempt status/);
  assert.equal(database.calls.length, 0);
});
