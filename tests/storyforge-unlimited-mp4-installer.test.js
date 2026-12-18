'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { patchServer, patchFrontend, patchProduction, patchPackageJson } = require('../apply-storyforge-unlimited-mp4-v1');

const serverFixture = [
  "const crypto = require('crypto');",
  'const GENERATION_LIMIT = 3;',
  'const jobs = new Map();',
  "app.post('/api/generate', (req, res) => {",
  '  if (recent.length >= GENERATION_LIMIT) {',
  "    return res.status(429).json({ error: 'Generation limit reached.' });",
  '  }',
  '});',
  'async function loadPersistedJob(jobId) { return null; }',
  "app.get('/api/videos/:videoKey/review', (req, res) => res.json({}));",
  'module.exports = {',
  '  persistJob, loadPersistedJob, recoverPendingJobs,',
  '  startJob, submitWithQueueRetries, refreshProviderStatus,',
  '  scheduleRetryTimer, scheduleProviderPoll, retryTimers, providerPollTimers',
  '};'
].join('\n');

const productionFixture = [
  "'use strict';",
  "  if (generateBtn) generateBtn.addEventListener('click', startGeneration);"
].join('\n');

const frontendFixture = [
  'async function fixture() {',
  "'use strict';",
  '    let busy = false;',
  "    function setStatus(message, kind = 'info') {}",
  '    async function api(url, options = {}) { return {}; }',
  '    async function createPlan() {',
  '    }',
  'function renderGallery() {',
  '  gallery.innerHTML = `<h2 style="margin-top:0">Generated Scene Clips (${state.completedScenes.length}/${total})</h2><p style="opacity:.75">Each scene is a separate video clip. This release does not yet stitch the clips into one MP4.</p>`;',
  '      if (state.completedScenes.length && mainVideo && state.completedScenes[0]?.videoUrl) {',
  '        mainVideo.src = state.completedScenes[0].videoUrl;',
  "    mainVideo.style.display = 'block';",
  "    placeholder && (placeholder.style.display = 'none');",
  '  }',
  '}',
  '              state.completedScenes.push({ number: index + 1, title: entry.title || state.plan.scenes[index].title, videoUrl: data.videoUrl, prompt: entry.prompt || buildScenePrompt(state.plan.scenes[index], index), seconds });',
  '        syncNextSceneIndex();',
  "        state.status = 'completed';",
  "        setStatus(`All ${total} scene clips have been generated. They are available individually below.`, 'success');",
  '    if (state.plan) renderMovieBible();',
  '    if (state.completedScenes.length) renderGallery();',
  '}'
].join('\n');

test('server patch adds configurable app cap and merge endpoints, and is idempotent', () => {
  const patched = patchServer(serverFixture);
  assert.match(patched, /STORYFORGE_GENERATION_LIMIT/);
  assert.match(patched, /GENERATION_LIMIT > 0 && recent.length >= GENERATION_LIMIT/);
  assert.match(patched, /\/api\/videos\/merge/);
  assert.match(patched, /\/api\/merges\/:mergeId\/download/);
  assert.match(patched, /videoMerger/);
  assert.equal(patchServer(patched), patched);
});

test('frontend patch stores job IDs and triggers one automatic MP4 merge', () => {
  const patched = patchFrontend(frontendFixture);
  assert.match(patched, /jobId: entry\.jobId/);
  assert.match(patched, /ensureMergedOutput/);
  assert.match(patched, /Complete Movie — MP4/);
  assert.match(patched, /\/api\/videos\/merge/);
  assert.equal(patchFrontend(patched), patched);
});

test('production player and download button switch to the merged MP4', () => {
  const patched = patchProduction(productionFixture);
  assert.match(patched, /storyforge:merged-video-ready/);
  assert.match(patched, /latestVideoUrl = downloadUrl\.href/);
  assert.equal(patchProduction(patched), patched);
});

test('package patch pins FFmpeg and inserts the new installer after Server Engine v6', () => {
  const input = JSON.stringify({
    scripts: {
      start: 'node apply-storyforge-server-engine-v6.js && node server.js',
      test: 'node --test && node apply-storyforge-server-engine-v6.js'
    },
    dependencies: { express: '^4.21.2', pg: '^8.23.1' }
  });
  const patched = JSON.parse(patchPackageJson(input));
  assert.equal(patched.dependencies['ffmpeg-static'], '5.3.0');
  assert.match(patched.scripts.start, /apply-storyforge-unlimited-mp4-v1\.js && node server\.js/);
  assert.match(patched.scripts.test, /apply-storyforge-server-engine-v6\.js && node apply-storyforge-unlimited-mp4-v1\.js/);
  assert.equal(patchPackageJson(JSON.stringify(patched)), JSON.stringify(patched, null, 2) + '\n');
});
