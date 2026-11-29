'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  toPersistedJobStatus,
  buildPersistedJob,
  recoverPersistedJob
} = require('./postgres-job-lifecycle');

 test('maps temporary StoryForge submission states to the allowed database status', () => {
  assert.equal(toPersistedJobStatus('queued'), 'queued');
  assert.equal(toPersistedJobStatus('submitting'), 'processing');
  assert.equal(toPersistedJobStatus('retrying'), 'processing');
  assert.equal(toPersistedJobStatus('retry_wait'), 'processing');
  assert.equal(toPersistedJobStatus('processing'), 'provider_submitted');
  assert.equal(toPersistedJobStatus('completed'), 'completed');
  assert.equal(toPersistedJobStatus('failed'), 'failed');
  assert.equal(toPersistedJobStatus('cancelled'), 'cancelled');
});

test('rejects unknown in-memory statuses rather than persisting invalid enum values', () => {
  assert.throws(() => toPersistedJobStatus('waiting_for_magic'), /Unsupported in-memory job status/);
});

test('buildPersistedJob maps provider output, attempts, and timestamps', () => {
  const result = buildPersistedJob({
    jobId: '00000000-0000-0000-0000-000000000001',
    status: 'processing', provider: 'agnes', videoId: 'agnes-123',
    retryCount: 1, startedAt: '2026-11-29T04:00:00.000Z'
  });
  assert.equal(result.status, 'provider_submitted');
  assert.equal(result.providerJobId, 'agnes-123');
  assert.equal(result.attempts, 2);
  assert.equal(result.startedAt, '2026-11-29T04:00:00.000Z');
  assert.equal(result.resultUrl, null);
});

test('buildPersistedJob records completion timestamp and rejects invalid input', () => {
  const result = buildPersistedJob({ jobId: 'job-1', status: 'completed', attempts: 1 });
  assert.equal(result.status, 'completed');
  assert.ok(Number.isFinite(Date.parse(result.completedAt)));
  assert.throws(() => buildPersistedJob({ status: 'queued' }), /jobId/);
  assert.throws(() => buildPersistedJob({ jobId: 'job-2', status: 'unknown' }), /Unsupported/);
});

test('recoverPersistedJob restores provider identifiers and saved settings', () => {
  const job = recoverPersistedJob({
    id: '00000000-0000-0000-0000-000000000001',
    prompt: 'A forest journey', status: 'provider_submitted', attempts: 2,
    provider_job_id: 'agnes-123', result_url: null, error_message: null,
    settings: { model: 'agnes-test', seconds: 12, aspectRatio: '9:16', videoKey: 'video-1', versionId: 'version-1' },
    created_at: '2026-11-29T04:00:00.000Z', updated_at: '2026-11-29T04:01:00.000Z'
  });
  assert.equal(job.jobId, '00000000-0000-0000-0000-000000000001');
  assert.equal(job.status, 'processing');
  assert.equal(job.videoId, 'agnes-123');
  assert.equal(job.model, 'agnes-test');
  assert.equal(job.seconds, 12);
  assert.equal(job.aspectRatio, '9:16');
  assert.equal(job.videoKey, 'video-1');
  assert.equal(job.versionId, 'version-1');
  assert.equal(job.retryCount, 1);
});

test('recoverPersistedJob uses safe defaults and rejects malformed rows', () => {
  const job = recoverPersistedJob({ id: 'id-2', prompt: 'Prompt', status: 'queued' });
  assert.equal(job.status, 'queued');
  assert.equal(job.seconds, 8);
  assert.equal(job.aspectRatio, '16:9');
  assert.equal(job.videoKey, 'id-2');
  assert.throws(() => recoverPersistedJob(null), /database job row/);
});
