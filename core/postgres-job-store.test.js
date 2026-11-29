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
const sampleJob = {
  id: JOB_ID, prompt: 'A test story', status: 'queued',
  settings: { seconds: 8 }, attempts: 0, max_attempts: 4
};

test('createJob inserts using the existing schema and returns database UUID', async () => {
  const db = new FakeDatabase([{ rows: [sampleJob] }]);
  const store = createPostgresJobStore(db);
  const result = await store.createJob({ prompt: ' A test story ', settings: { seconds: 8, aspectRatio: '16:9' } });
  assert.equal(result.created, true);
  assert.equal(result.job.id, JOB_ID);
  assert.match(db.calls[0].sql, /INSERT INTO sf_jobs/);
  assert.deepEqual(db.calls[0].params, ['A test story', JSON.stringify({ seconds: 8, aspectRatio: '16:9' }), 'agnes', 4, null]);
});

test('createJob returns an existing job after an idempotency conflict', async () => {
  const db = new FakeDatabase([{ rows: [] }, { rows: [{ ...sampleJob, idempotency_key: 'request-1' }] }]);
  const result = await createPostgresJobStore(db).createJob({ prompt: 'A story', idempotencyKey: 'request-1' });
  assert.equal(result.created, false);
  assert.equal(result.job.idempotency_key, 'request-1');
  assert.equal(db.calls.length, 2);
});

test('listRecoverableJobs selects only active persisted states with a bounded limit', async () => {
  const db = new FakeDatabase([{ rows: [sampleJob] }]);
  const rows = await createPostgresJobStore(db).listRecoverableJobs(25);
  assert.equal(rows.length, 1);
  assert.match(db.calls[0].sql, /queued.*processing.*provider_submitted/s);
  assert.deepEqual(db.calls[0].params, [25]);
  await assert.rejects(() => createPostgresJobStore(new FakeDatabase()).listRecoverableJobs(501), /between 1 and 500/);
});

test('addEvent stores structured metadata as JSONB', async () => {
  const event = { id: 15, event_type: 'job_created' };
  const db = new FakeDatabase([{ rows: [event] }]);
  const result = await createPostgresJobStore(db).addEvent(JOB_ID, 'job_created', 'Created', { source: 'api' });
  assert.equal(result.event_type, 'job_created');
  assert.deepEqual(db.calls[0].params, [JOB_ID, 'job_created', 'Created', JSON.stringify({ source: 'api' })]);
});

test('startAttempt atomically updates the job and inserts an attempt', async () => {
  const attempt = { job_id: JOB_ID, attempt_number: 1, status: 'started' };
  const db = new FakeDatabase([{ rows: [attempt] }]);
  const result = await createPostgresJobStore(db).startAttempt(JOB_ID, 1, 'agnes');
  assert.equal(result.attempt_number, 1);
  assert.match(db.calls[0].sql, /WITH updated_job AS/);
  assert.deepEqual(db.calls[0].params, [JOB_ID, 1, 'agnes']);
});

test('finishAttempt records terminal provider outcomes', async () => {
  const db = new FakeDatabase([{ rows: [{ status: 'submitted' }] }]);
  const result = await createPostgresJobStore(db).finishAttempt(JOB_ID, 1, {
    status: 'submitted', providerJobId: 'agnes-job-1'
  });
  assert.equal(result.status, 'submitted');
  assert.deepEqual(db.calls[0].params, [JOB_ID, 1, 'submitted', 'agnes-job-1', null]);
});

test('updateJob uses allow-listed fields and parameterized values', async () => {
  const db = new FakeDatabase([{ rows: [{ ...sampleJob, status: 'provider_submitted' }] }]);
  const result = await createPostgresJobStore(db).updateJob(JOB_ID, {
    status: 'provider_submitted', providerJobId: 'agnes-1',
    settings: { model: 'agnes-test' }
  });
  assert.equal(result.status, 'provider_submitted');
  assert.deepEqual(db.calls[0].params, ['provider_submitted', 'agnes-1', JSON.stringify({ model: 'agnes-test' }), JOB_ID]);
  await assert.rejects(createPostgresJobStore(new FakeDatabase()).updateJob(JOB_ID, { prompt: 'no' }), /Unsupported job update field/);
});

test('getJob reads with UUID parameterization', async () => {
  const db = new FakeDatabase([{ rows: [sampleJob] }]);
  assert.equal((await createPostgresJobStore(db).getJob(JOB_ID)).id, JOB_ID);
  assert.deepEqual(db.calls[0].params, [JOB_ID]);
  assert.match(db.calls[0].sql, /j\.id = \$1::uuid/);
  assert.match(db.calls[0].sql, /LEFT JOIN LATERAL/);
});

test('input validation rejects malformed data before SQL', async () => {
  const db = new FakeDatabase();
  const store = createPostgresJobStore(db);
  await assert.rejects(store.createJob({ prompt: ' ' }), /prompt/);
  await assert.rejects(store.createJob({ prompt: 'ok', maxAttempts: 0 }), /maxAttempts/);
  await assert.rejects(store.finishAttempt(JOB_ID, 1, { status: 'unknown' }), /Unsupported attempt status/);
  await assert.rejects(store.addEvent(JOB_ID, 'event', null, []), /metadata/);
  assert.equal(db.calls.length, 0);
});
