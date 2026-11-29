'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
test('keeps learning, static-site and local story routes', () => {
  assert.match(server, /app\.use\('\/api\/learning', createLearningRouter\(\)\)/);
  assert.match(server, /app\.use\(express\.static\(path\.join\(__dirname, 'public'\)\)\)/);
  assert.match(server, /app\.get\('\/',/);
  assert.match(server, /app\.post\('\/api\/storyforge',/);
});
test('keeps Agnes generation, health and status endpoints', () => {
  assert.match(server, /app\.get\('\/api\/health',/);
  assert.match(server, /app\.post\('\/api\/generate',/);
  assert.match(server, /app\.get\('\/api\/jobs\/:jobId',/);
});
test('keeps video feedback, revision and version endpoints', () => {
  for (const route of ["'/api/videos/:videoKey/review'", "'/api/videos/:videoKey/feedback'", "'/api/videos/:videoKey/analyze-feedback'", "'/api/videos/:videoKey/revisions'", "'/api/videos/:videoKey/versions'", "'/api/videos/:videoKey/versions/:versionId'", "'/api/videos/:videoKey/versions/:versionId/restore'", "'/api/videos/:videoKey/compare'", "'/api/videos/:videoKey/approve'"]) assert.ok(server.includes(route), `Missing route ${route}`);
});
test('uses the shared PostgreSQL runtime and is safe to import in tests', () => {
  assert.match(server, /require\('\.\/core\/postgres-store'\)/);
  assert.match(server, /createOptionalPostgresJobRuntime\(\{ database: sharedPostgresStore \}\)/);
  assert.match(server, /if \(require\.main === module\)/);
});
