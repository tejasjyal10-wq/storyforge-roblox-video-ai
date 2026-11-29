'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'production.js'), 'utf8');
test('Production retains the health, generation and job polling contract', () => {
  assert.match(source, /fetch\('\/api\/health'/);
  assert.match(source, /fetch\('\/api\/generate'/);
  assert.match(source, /fetch\(`\/api\/jobs\/\$\{encodeURIComponent\(jobId\)\}`/);
  assert.match(source, /data\.providerConfigured/);
  assert.match(source, /data\.database\?\.configured/);
  assert.match(source, /PostgreSQL connection verified/);
  assert.match(source, /data\.status === 'completed' && data\.videoUrl/);
});
test('Production preserves feedback notes, downloads and saved-job recovery', () => {
  assert.match(source, /storyforge_production_notes_/);
  assert.match(source, /StoryForge_Video\.mp4/);
  assert.match(source, /showVideo\(data\.videoUrl\)/);
  assert.match(source, /storyforge_last_job/);
  assert.match(source, /monitorExistingJob\(savedJob\)/);
  assert.match(source, /storyforge_last_job_story_id/);
});
