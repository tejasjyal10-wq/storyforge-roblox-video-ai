'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('keeps the existing StoryForge learning, static-site and local story routes', () => {
  assert.match(server, /app\.use\('\/api\/learning', createLearningRouter\(\)\)/);
  assert.match(server, /app\.use\(express\.static\(path\.join\(__dirname, 'public'\)\)\)/);
  assert.match(server, /app\.get\('\/',/);
  assert.match(server, /app\.post\('\/api\/storyforge',/);
});

test('keeps the existing Agnes generation and job status endpoints', () => {
  assert.match(server, /app\.post\('\/api\/generate',/);
  assert.match(server, /app\.get\('\/api\/jobs\/:jobId',/);
});

test('keeps all video review, feedback, revision, version and approval endpoints', () => {
  for (const route of [
    "'/api/videos/:videoKey/review'",
    "'/api/videos/:videoKey/feedback'",
    "'/api/videos/:videoKey/analyze-feedback'",
    "'/api/videos/:videoKey/revisions'",
    "'/api/videos/:videoKey/versions'",
    "'/api/videos/:videoKey/versions/:versionId'",
    "'/api/videos/:videoKey/versions/:versionId/restore'",
    "'/api/videos/:videoKey/compare'",
    "'/api/videos/:videoKey/approve'"
  ]) assert.ok(server.includes(route), `Missing existing route ${route}`);
});

test('keeps the repository shared PostgreSQL store and runtime entrypoint', () => {
  assert.match(server, /require\('\.\/core\/postgres-store'\)/);
  assert.match(server, /createOptionalPostgresJobRuntime\(\{ database: sharedPostgresStore \}\)/);
  assert.match(server, /if \(require\.main === module\)/);
});
