'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  MARKER,
  patchBrainEngineTests,
  patchStudioHtml,
  patchBrainEngineInstaller,
  patchPackageJson,
  applyAuditRepairV2
} = require('../apply-storyforge-audit-repair-v2');
const { applyStoryForgeUnlimitedMp4Repair } = require('../apply-storyforge-unlimited-mp4-v1');

const oldBrainTests = [
  "test('POLO is the primary planner when configured and prevents Agnes planning calls', async () => {});",
  "test('POLO failure falls back to the existing Agnes supervisor and records why', async () => {});",
  "test('strict POLO mode never falls back to Agnes, even when the UI requests Strong Brain', async () => {});"
].join('\n');

test('audit installer preserves automatic POLO planning and Agnes recovery tests', () => {
  const patched = patchBrainEngineTests(oldBrainTests);
  assert.equal(patched, oldBrainTests);
  assert.match(patched, /POLO is the primary planner when configured/);
  assert.match(patched, /POLO failure falls back to the existing Agnes supervisor/);
  assert.match(patched, /strict POLO mode never falls back to Agnes/);
  assert.doesNotMatch(patched, /configured POLO is not used automatically/);
  assert.equal(patchBrainEngineTests(patched), patched);
});
test('Studio help explains multi-scene movie assembly', () => {
  const old = '<p>Choose one 4-, 8-, or 12-second clip. Longer multi-clip story assembly is not connected yet.</p>';
  const patched = patchStudioHtml(old);
  assert.match(patched, /duration for each scene/);
  assert.match(patched, /assembles the completed clips into one movie/);
  assert.equal(patchStudioHtml(patched), patched);
});

test('Dual-Brain installer preserves existing V6 and MP4 startup/test commands', () => {
  const original = [
    'function patchPackageJson(source) {',
    '  const pkg = JSON.parse(source);',
    '  pkg.scripts = pkg.scripts || {};',
    "  pkg.scripts.start = 'node apply-storyforge-brain-engine-v3.js && node server.js';",
    "  pkg.scripts.test = 'node apply-storyforge-brain-engine-v3.js && node --test';",
    "  return `${JSON.stringify(pkg, null, 2)}\\n`;",
    '}',
    'function atomicWrite(file, content) {}'
  ].join('\n');
  const patched = patchBrainEngineInstaller(original);
  assert.match(patched, /ensureBeforeAnchor/);
  assert.match(patched, /STORYFORGE_AUDIT_REPAIR_V2_BRAIN_ENGINE_STARTUP/);
  assert.equal(patchBrainEngineInstaller(patched), patched);
  const run = new Function('source', patched.slice(patched.indexOf('function patchPackageJson'), patched.indexOf('\nfunction atomicWrite')) + '; return patchPackageJson(source);');
  const packageInput = JSON.stringify({ scripts: {
    start: 'node apply-storyforge-startup-compat-v5.js && node apply-storyforge-server-engine-v6.js && node apply-storyforge-unlimited-mp4-v1.js && node server.js',
    test: 'node apply-storyforge-startup-compat-v5.js && node --test && node apply-storyforge-server-engine-v6.js && node apply-storyforge-unlimited-mp4-v1.js'
  } });
  const result = JSON.parse(run(packageInput));
  assert.match(result.scripts.start, /server-engine-v6\.js && node apply-storyforge-unlimited-mp4-v1\.js && node server\.js/);
  assert.match(result.scripts.test, /node --test && node apply-storyforge-server-engine-v6\.js && node apply-storyforge-unlimited-mp4-v1\.js/);
});

test('Dual-Brain audit patch preserves Render launcher and test wiring', () => {
  const original = [
    'function patchPackageJson(source) {',
    '  const pkg = JSON.parse(source);',
    '  pkg.scripts = pkg.scripts || {};',
    "  pkg.scripts.start = 'node apply-storyforge-brain-engine-v3.js && node server.js';",
    "  pkg.scripts.test = 'node apply-storyforge-brain-engine-v3.js && node --test';",
    "  return JSON.stringify(pkg, null, 2) + '\\n';",
    '}',
    'function atomicWrite(file, content) {}'
  ].join('\n');
  const patched = patchBrainEngineInstaller(original);
  const run = new Function('source', patched.slice(
    patched.indexOf('function patchPackageJson'),
    patched.indexOf('\nfunction atomicWrite')
  ) + '; return patchPackageJson(source);');

  const input = JSON.stringify({ scripts: {
    start: 'node storyforge-render-start.js',
    test: 'node apply-storyforge-startup-compat-v5.js && node apply-storyforge-brain-engine-v3.js && node --test'
  } });
  const result = JSON.parse(run(input));
  assert.equal(result.scripts.start, 'node storyforge-render-start.js');
  assert.equal(
    result.scripts.test,
    'node apply-storyforge-startup-compat-v5.js && node apply-storyforge-brain-engine-v3.js && node --test'
  );
});

test('package wiring runs the audit installer and MP4 installer in safe startup order', () => {
  const input = JSON.stringify({
    scripts: {
      prestart: 'node apply-storyforge-main-repair-v1.js && node apply-storyforge-volume-repair-v1.js',
      start: 'node apply-storyforge-startup-compat-v5.js && node apply-storyforge-brain-engine-v3.js && node apply-storyforge-server-engine-v6.js && node server.js',
      pretest: 'node apply-storyforge-volume-repair-v1.js',
      test: 'node apply-storyforge-startup-compat-v5.js && node apply-storyforge-brain-engine-v3.js && node --test && node apply-storyforge-server-engine-v6.js'
    },
    dependencies: { express: '^4.21.2', pg: '^8.23.1' }
  });
  const result = JSON.parse(patchPackageJson(input));
  assert.equal(result.dependencies['ffmpeg-static'], '5.3.0');
  assert.equal(result.scripts.prestart, undefined, 'Render startup must not create an npm prestart lifecycle');
  assert.ok(result.scripts.pretest.includes('apply-storyforge-audit-repair-v2.js'));
  assert.match(result.scripts.start, /server-engine-v6\.js && node apply-storyforge-unlimited-mp4-v1\.js && node server\.js/);
  assert.ok(result.scripts.test.endsWith('node apply-storyforge-unlimited-mp4-v1.js'));
});

test('audit repair and MP4 installer run together against a continuity-shaped project', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storyforge-full-repair-v2-'));
  try {
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(root, 'public'), { recursive: true });
    fs.mkdirSync(path.join(root, 'core'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'apply-storyforge-unlimited-mp4-v1.js'), path.join(root, 'apply-storyforge-unlimited-mp4-v1.js'));
    fs.copyFileSync(path.join(__dirname, '..', 'core', 'storyforge-video-merger.js'), path.join(root, 'core', 'storyforge-video-merger.js'));
    fs.writeFileSync(path.join(root, 'apply-storyforge-brain-engine-v3.js'), [
      'function patchPackageJson(source) {',
      '  const pkg = JSON.parse(source);',
      '  pkg.scripts = pkg.scripts || {};',
      "  pkg.scripts.start = 'node apply-storyforge-brain-engine-v3.js && node server.js';",
      "  pkg.scripts.test = 'node apply-storyforge-brain-engine-v3.js && node --test';",
      "  return JSON.stringify(pkg, null, 2) + '\\n';",
      '}',
      'function atomicWrite(file, content) {}'
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'tests', 'brain-engine-v3.test.js'), oldBrainTests);
    fs.writeFileSync(path.join(root, 'public', 'studio.html'), '<p>Choose one 4-, 8-, or 12-second clip. Longer multi-clip story assembly is not connected yet.</p>');
    fs.writeFileSync(path.join(root, 'server.js'), [
      "const crypto = require('crypto');",
      'const GENERATION_LIMIT = 12; // Up to 10 scene clips plus room for retries/new standalone clips per hour.',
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
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'public', 'storyforge-continuity.js'), [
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
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'public', 'production.js'), [
      "'use strict';",
      "  if (generateBtn) generateBtn.addEventListener('click', startGeneration);"
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: {
      prestart: 'node apply-storyforge-main-repair-v1.js && node apply-storyforge-volume-repair-v1.js && node apply-storyforge-audit-repair-v2.js',
      start: 'node apply-storyforge-startup-compat-v5.js && node apply-storyforge-brain-engine-v3.js && node apply-storyforge-server-engine-v6.js && node apply-storyforge-unlimited-mp4-v1.js && node server.js',
      pretest: 'node apply-storyforge-volume-repair-v1.js && node apply-storyforge-audit-repair-v2.js',
      test: 'node apply-storyforge-startup-compat-v5.js && node apply-storyforge-brain-engine-v3.js && node --test && node apply-storyforge-server-engine-v6.js && node apply-storyforge-unlimited-mp4-v1.js'
    }, dependencies: { express: '^4.21.2', pg: '^8.23.1', 'ffmpeg-static': '5.3.0' } }));

    applyAuditRepairV2(root);
    const applied = applyStoryForgeUnlimitedMp4Repair(root);
    assert.equal(applied.serverChanged, true);
    assert.equal(applied.frontendChanged, true);
    assert.equal(applied.productionChanged, true);
    assert.match(fs.readFileSync(path.join(root, 'server.js'), 'utf8'), /STORYFORGE_GENERATION_LIMIT/);
    assert.match(fs.readFileSync(path.join(root, 'public', 'storyforge-continuity.js'), 'utf8'), /restartedExpiredMerge/);
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies['ffmpeg-static'], '5.3.0');
    assert.match(pkg.scripts.start, /server-engine-v6\.js && node apply-storyforge-unlimited-mp4-v1\.js && node server\.js/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('audit installer is safe to rerun in a repository-shaped fixture', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storyforge-audit-v2-'));
  try {
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(root, 'public'), { recursive: true });
    fs.mkdirSync(path.join(root, 'core'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'apply-storyforge-unlimited-mp4-v1.js'), path.join(root, 'apply-storyforge-unlimited-mp4-v1.js'));
    fs.writeFileSync(path.join(root, 'apply-storyforge-brain-engine-v3.js'), [
      'function patchPackageJson(source) {',
      '  const pkg = JSON.parse(source);',
      '  pkg.scripts = pkg.scripts || {};',
      "  pkg.scripts.start = 'node apply-storyforge-brain-engine-v3.js && node server.js';",
      "  pkg.scripts.test = 'node apply-storyforge-brain-engine-v3.js && node --test';",
      "  return `${JSON.stringify(pkg, null, 2)}\\n`;",
      '}',
      'function atomicWrite(file, content) {}'
    ].join('\n'));
    fs.copyFileSync(path.join(__dirname, '..', 'core', 'storyforge-video-merger.js'), path.join(root, 'core', 'storyforge-video-merger.js'));
    fs.writeFileSync(path.join(root, 'tests', 'brain-engine-v3.test.js'), oldBrainTests);
    fs.writeFileSync(path.join(root, 'public', 'studio.html'), '<p>Choose one 4-, 8-, or 12-second clip. Longer multi-clip story assembly is not connected yet.</p>');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: {
      prestart: 'node existing-prestart.js', start: 'node apply-storyforge-server-engine-v6.js && node server.js',
      pretest: 'node existing-pretest.js', test: 'node --test && node apply-storyforge-server-engine-v6.js'
    }, dependencies: { express: '^4.21.2' } }));

    const first = applyAuditRepairV2(root);
    assert.deepEqual(first.sort(), ['apply-storyforge-brain-engine-v3.js', 'package.json', 'public/studio.html']);
    assert.deepEqual(applyAuditRepairV2(root), []);
    assert.match(fs.readFileSync(path.join(root, 'tests', 'brain-engine-v3.test.js'), 'utf8'), /POLO is the primary planner when configured/);
    assert.match(fs.readFileSync(path.join(root, 'public', 'studio.html'), 'utf8'), /assembles the completed clips/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
