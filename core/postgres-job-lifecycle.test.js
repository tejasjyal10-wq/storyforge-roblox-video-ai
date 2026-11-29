'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toPersistedJobStatus, buildPersistedJob, recoverPersistedJob } = require('./postgres-job-lifecycle');

test('maps all supported local statuses to the database status constraint', () => {
  assert.equal(toPersistedJobStatus('queued'), 'queued');
  for (const state of ['submitting', 'retrying', 'retry_wait']) assert.equal(toPersistedJobStatus(state), 'processing');
  assert.equal(toPersistedJobStatus('processing'), 'provider_submitted');
  assert.equal(toPersistedJobStatus('completed'), 'completed');
  assert.equal(toPersistedJobStatus('failed'), 'failed');
  assert.equal(toPersistedJobStatus('cancelled'), 'cancelled');
  assert.throws(() => toPersistedJobStatus('unknown'), /Unsupported/);
});

test('builds the DB snapshot with provider identifiers, results, attempts and settings', () => {
  const result = buildPersistedJob({
    jobId: 'uuid', status: 'processing', videoId: 'agnes-7',
    videoUrl: 'https://cdn.example/video.mp4', attempts: 2,
    settings: { seconds: 12, versionId: 'ver-1' },
    startedAt: '2026-11-29T04:00:00.000Z'
  });
  assert.equal(result.status, 'provider_submitted');
  assert.equal(result.providerJobId, 'agnes-7');
  assert.equal(result.resultUrl, 'https://cdn.example/video.mp4');
  assert.equal(result.attempts, 2);
  assert.equal(result.settings.versionId, 'ver-1');
  assert.equal(result.startedAt, '2026-11-29T04:00:00.000Z');
});

test('builds completion timestamps and validates inputs', () => {
  const result = buildPersistedJob({ jobId: 'uuid', status: 'completed', attempts: 1 });
  assert.ok(Date.parse(result.completedAt));
  assert.throws(() => buildPersistedJob({ status: 'queued' }), /jobId/);
});

test('recovers persisted provider jobs for normal polling', () => {
  const job = recoverPersistedJob({
    id: 'uuid', prompt: 'Story', status: 'provider_submitted', attempts: 1,
    provider_job_id: 'agnes-1', result_url: null, error_message: null,
    max_attempts: 4, settings: { model: 'm', seconds: 12, aspectRatio: '9:16', videoKey: 'vk', versionId: 'ver' },
    created_at: '2026-11-29T04:00:00.000Z', updated_at: '2026-11-29T04:01:00.000Z'
  });
  assert.equal(job.status, 'processing');
  assert.equal(job.videoId, 'agnes-1');
  assert.equal(job.model, 'm');
  assert.equal(job.videoKey, 'vk');
  assert.equal(job.versionId, 'ver');
  assert.equal(job.maxAttempts, 4);
});

test('does not resubmit ambiguous interrupted submissions after restart', () => {
  const job = recoverPersistedJob({
    id: 'uuid', prompt: 'Story', status: 'processing', attempts: 1,
    provider_job_id: null, settings: {}, created_at: new Date(), updated_at: new Date()
  });
  assert.equal(job.status, 'failed');
  assert.match(job.error, /not automatically resubmitted/);
});

test('fully initialized queued jobs with no attempts remain safely recoverable', () => {
  const job = recoverPersistedJob({ id: 'uuid', prompt: 'Story', status: 'queued', attempts: 0, settings: { initializedForSubmission: true } });
  assert.equal(job.status, 'queued');
  assert.equal(job.videoKey, 'uuid');
});

test('does not submit queued rows that were not fully initialized before restart', () => {
  const job = recoverPersistedJob({ id: 'uuid', prompt: 'Story', status: 'queued', attempts: 0, settings: {} });
  assert.equal(job.status, 'failed');
  assert.match(job.error, /not fully initialized/);
});

test('does not leave provider_submitted rows without provider IDs as active', () => {
  const job = recoverPersistedJob({ id: 'uuid', prompt: 'Story', status: 'provider_submitted', attempts: 1, settings: {} });
  assert.equal(job.status, 'failed');
  assert.match(job.error, /not automatically resubmitted/);
});


test('resumes only explicitly persisted queue-full retry schedules', () => {
  const job = recoverPersistedJob({
    id: 'uuid', prompt: 'Story', status: 'processing', attempts: 1,
    provider_job_id: null, latest_attempt_status: 'failed',
    latest_attempt_error_message: 'Provider 503: The queue is full',
    settings: { retryPending: true, retryAfterMs: 12000, retryScheduledAt: Date.now() }
  });
  assert.equal(job.status, 'retry_wait');
  assert.equal(job.retryPending, true);
  assert.equal(job.retryAfterMs, 12000);
  assert.equal(job.attempts, 1);
});

test('does not resume retry when the failed attempt was not a known queue-full rejection', () => {
  const job = recoverPersistedJob({
    id: 'uuid', prompt: 'Story', status: 'processing', attempts: 1,
    provider_job_id: null, latest_attempt_status: 'failed',
    latest_attempt_error_message: 'Network timed out after request was sent',
    settings: { retryPending: true, retryAfterMs: 12000 }
  });
  assert.equal(job.status, 'failed');
  assert.match(job.error, /not automatically resubmitted/);
});
