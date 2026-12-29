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

test('server patch handles original 3-per-hour limit and adds configurable cap plus merge endpoints', () => {
  const patched = patchServer(serverFixture);
  assert.match(patched, /STORYFORGE_GENERATION_LIMIT/);
  assert.match(patched, /\?\? '12'/);
  assert.match(patched, /GENERATION_LIMIT > 0 && recent.length >= GENERATION_LIMIT/);
  assert.match(patched, /\/api\/videos\/merge/);
  assert.match(patched, /\/api\/merges\/:mergeId\/download/);
  assert.match(patched, /videoMerger/);
  assert.equal(patchServer(patched), patched);
});

test('server patch upgrades an already-installed v1 cap from 3 to the continuity default of 12', () => {
  const fresh = patchServer(serverFixture);
  const currentLimit = "const generationLimitSetting = Number.parseInt(process.env.STORYFORGE_GENERATION_LIMIT ?? '12', 10);\nconst GENERATION_LIMIT = Number.isFinite(generationLimitSetting) && generationLimitSetting >= 0 ? generationLimitSetting : 12; // 0 disables StoryForge's own hourly cap; Agnes quotas still apply.";
  const legacyLimit = "const generationLimitSetting = Number.parseInt(process.env.STORYFORGE_GENERATION_LIMIT ?? '3', 10);\nconst GENERATION_LIMIT = Number.isFinite(generationLimitSetting) && generationLimitSetting >= 0 ? generationLimitSetting : 3; // 0 disables StoryForge's own hourly cap; provider quotas still apply.";
  assert.ok(fresh.includes(currentLimit));
  const alreadyInstalledOldV1 = fresh.replace(currentLimit, legacyLimit);
  const upgraded = patchServer(alreadyInstalledOldV1);
  assert.ok(upgraded.includes(currentLimit));
  assert.doesNotMatch(upgraded, /STORYFORGE_GENERATION_LIMIT \?\? '3'/);
});

test('server patch also handles continuity engine 12-per-hour declaration', () => {
  const fixture = serverFixture.replace(
    'const GENERATION_LIMIT = 3;',
    'const GENERATION_LIMIT = 12; // Up to 10 scene clips plus room for retries/new standalone clips per hour.'
  );
  const patched = patchServer(fixture);
  assert.match(patched, /STORYFORGE_GENERATION_LIMIT/);
  assert.match(patched, /\?\? '12'/);
  assert.match(patched, /const GENERATION_LIMIT = Number\.isFinite\(generationLimitSetting\)/);
});

test('frontend stores scene job IDs, assembles an MP4, and can rebuild expired merge outputs', () => {
  const patched = patchFrontend(frontendFixture);
  assert.match(patched, /jobId: entry\.jobId/);
  assert.match(patched, /ensureMergedOutput/);
  assert.match(patched, /Complete Movie — MP4/);
  assert.match(patched, /\/api\/videos\/merge/);
  assert.match(patched, /restartedExpiredMerge/);
  assert.match(patched, /method: 'HEAD'/);
  assert.equal(patchFrontend(patched), patched);
});

test('frontend patch upgrades an already-installed v1 merge helper for expired outputs', () => {
  const oldInstalledFrontend = [
    "'use strict';",
    '// STORYFORGE_AUTOMATIC_MP4_V1',
    '    async function ensureMergedOutput() {',
    '      if (state.mergedVideoUrl) return state.mergedVideoUrl;',
    '      if (mergeBusy) return null;',
    '    }',
    '    async function createPlan() {',
    '    }',
    '    if (state.completedScenes.length === total && !state.mergedVideoUrl && state.completedScenes.every(clip => clip.jobId)) {',
    '    }'
  ].join('\n');
  const upgraded = patchFrontend(oldInstalledFrontend);
  assert.match(upgraded, /restartedExpiredMerge/);
  assert.match(upgraded, /method: 'HEAD'/);
  assert.doesNotMatch(upgraded, /completedScenes\.length === total && !state\.mergedVideoUrl/);
});

test('production player and download button switch to the merged MP4', () => {
  const patched = patchProduction(productionFixture);
  assert.match(patched, /storyforge:merged-video-ready/);
  assert.match(patched, /latestVideoUrl = downloadUrl\.href/);
  assert.equal(patchProduction(patched), patched);
});

test('package patch pins FFmpeg and inserts the installer after Server Engine v6', () => {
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
  assert.match(patched.scripts.test, /node apply-storyforge-unlimited-mp4-v1\.js/);
  assert.equal(patchPackageJson(JSON.stringify(patched)), JSON.stringify(patched, null, 2) + '\n');
});

test('package patch preserves Render launcher and still wires MP4 installer into tests', () => {
  const input = JSON.stringify({
    scripts: {
      start: 'node storyforge-render-start.js',
      test: 'node apply-storyforge-startup-compat-v5.js && node apply-storyforge-brain-engine-v3.js && node --test && node apply-storyforge-server-engine-v6.js'
    },
    dependencies: { express: '^4.21.2', pg: '^8.23.1' }
  });
  const patched = JSON.parse(patchPackageJson(input));
  assert.equal(patched.scripts.start, 'node storyforge-render-start.js');
  assert.match(patched.scripts.test, /node apply-storyforge-unlimited-mp4-v1\.js/);
  assert.equal(patchPackageJson(JSON.stringify(patched)), JSON.stringify(patched, null, 2) + '\\n');
});
