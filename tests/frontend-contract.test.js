const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const server = read('server.js');
const studioHtml = read('public/studio.html');
const studioJs = read('public/studio.js');
const productionJs = read('public/production.js');

test('backend allows eight total Agnes submission attempts', () => {
  assert.match(server, /const MAX_JOB_ATTEMPTS = 8;/);
  assert.match(server, /const RETRY_DELAYS_MS = \[30000, 60000, 120000, 240000, 300000, 300000, 300000\];/);
  assert.match(server, /error\.status === 503 && \/queue\\s\+is\\s\+full\/i\.test\(error\.message\)/);
});

test('Studio offers only clip lengths accepted by the current generation endpoint', () => {
  const values = [...studioHtml.matchAll(/<option value="(\d+)"/g)].map(match => match[1]);
  assert.deepEqual(values.filter(value => ['4', '8', '12'].includes(value)), ['4', '8', '12']);
  assert.match(studioHtml, /A story can contain multiple scenes, and StoryForge assembles the completed clips into one movie\./);
});

test('Studio stores the chosen duration and Production sends it to the backend', () => {
  assert.match(studioJs, /duration: \[4, 8, 12\]\.includes\(selectedDuration\) \? selectedDuration : 8/);
  assert.match(productionJs, /function getClipSeconds\(config\)/);
  assert.match(productionJs, /requestGeneration\(prompt, seconds\)/);
  assert.match(productionJs, /JSON\.stringify\(\{ prompt, seconds, aspect_ratio: '16:9' \}\)/);
});

test('Production monitoring uses a time window rather than a 15-check cutoff', () => {
  assert.match(productionJs, /const MONITOR_WINDOW_MS = 45 \* 60 \* 1000;/);
  assert.match(productionJs, /while \(polling && Date\.now\(\) < deadline\)/);
  assert.doesNotMatch(productionJs, /const maxChecks = 15/);
});

test('Production resumes a saved job instead of submitting a duplicate', () => {
  assert.match(productionJs, /const savedJob = getSavedJobForStory\(config\);/);
  assert.match(productionJs, /await monitorExistingJob\(savedJob\);/);
  assert.match(productionJs, /CHECK GENERATION STATUS/);
});

for (const [name, html] of [['Studio', studioHtml]]) {
  test(`${name} HTML has no duplicate element IDs`, () => {
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
    const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
    assert.deepEqual(duplicates, []);
  });
}
