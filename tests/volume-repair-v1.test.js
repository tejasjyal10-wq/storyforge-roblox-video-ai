'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  MARKER,
  patchVideoEngineInstaller,
  patchContinuityUi,
  patchBrainEngine,
  patchPackageJson,
  applyVolumeRepairV1
} = require('../apply-storyforge-volume-repair-v1');

const oldRequest = "body: JSON.stringify({ model: MODEL, prompt: job.prompt, mode: 'text', seconds: String(job.seconds), size: '720P', aspect_ratio: job.aspectRatio })";

test('v6 video submission forwards reference images when provided and stays text-only otherwise', () => {
  const source = `const newSubmit = String.raw\`\n  data = await apiFetch(BASE + '/v1/videos', {\n    ${oldRequest}\n  });\n\`;`;
  const patched = patchVideoEngineInstaller(source);
  assert.match(patched, /mode: Array\.isArray\(job\.referenceImages\).*'reference' : 'text'/);
  assert.match(patched, /images: job\.referenceImages\.slice\(0, 5\)/);
  assert.match(patchVideoEngineInstaller(patched), new RegExp(MARKER));
});

test('continuity UI defaults to one worker and does not request a reference image by default', () => {
  const workerMarkup = `<option value="1">1 worker — safer, slower</option>
          <option value="2" selected>2 workers — recommended</option>
          <option value="3">3 workers — higher provider load</option>`;
  const source = [
    "'use strict';",
    '(() => {',
    '  const POLL_INTERVAL_MS = 10000;',
    "  const reference = '<input id=\"storyCharacterReference\" type=\"checkbox\" checked style=\"width:auto;margin-top:3px\">';",
    `  const workers = \`${workerMarkup}\`;`,
    '  const first = Number(config.videoWorkers) || 2;',
    '  const second = Number(config.videoWorkers) || 2;',
    '})();'
  ].join('\n');
  const patched = patchContinuityUi(source);
  assert.doesNotMatch(patched, /storyCharacterReference[^>]*checked/);
  assert.match(patched, /value="1" selected/);
  assert.doesNotMatch(patched, /value="2" selected/);
  assert.equal((patched.match(/Number\(config\.videoWorkers\) \|\| 1/g) || []).length, 2);
  assert.match(patched, new RegExp(`${MARKER}_UI`));
});

test('planner prefers configured POLO in auto mode and upgrades the previous Agnes-only rule', () => {
  const source = [
    "const providerMode = String(process.env.STORYFORGE_PLANNER_PROVIDER || 'auto').trim().toLowerCase();",
    "const strictPoloMode = strictPolo || providerMode === 'polo';",
    "const explicitBrainMode = ['quick', 'strong'].includes(request.brainMode);",
    "    const shouldUsePolo = poloBrain && poloBrain.configured &&",
    "      (strictPoloMode || (!explicitBrainMode && !['agnes', 'legacy'].includes(providerMode)));"
  ].join('\n');
  const patched = patchBrainEngine(source);
  assert.ok(patched.includes('shouldUsePolo = poloBrain && poloBrain.configured &&'));
  assert.ok(patched.includes("!['agnes', 'legacy'].includes(providerMode)"));
  assert.ok(patched.includes('prefer POLO in automatic mode'));
  assert.equal(patchBrainEngine(patched), patched);
  const oldPolicy = source.replace(
    "    const shouldUsePolo = poloBrain && poloBrain.configured &&\n      (strictPoloMode || (!explicitBrainMode && !['agnes', 'legacy'].includes(providerMode)));",
    "    // " + MARKER + "_PLANNER: keep StoryForge on Agnes unless an alternate planner is explicitly selected.\n    const shouldUsePolo = poloBrain && poloBrain.configured && strictPoloMode;"
  );
  assert.ok(patchBrainEngine(oldPolicy).includes('prefer POLO in automatic mode'));
});
test('package lifecycle runs the patch before Render start and before tests', () => {
  const pkg = {
    scripts: {
      prestart: 'node apply-storyforge-main-repair-v1.js && node apply-storyforge-production-reliability-v4.js',
      start: 'node apply-storyforge-startup-compat-v5.js && node apply-storyforge-brain-engine-v3.js && node apply-storyforge-cloudflare-ai-v1.js && node apply-storyforge-server-engine-v6.js && node server.js',
      pretest: 'node apply-storyforge-main-repair-v1.js && node apply-storyforge-production-reliability-v4.js --test-fixes',
      test: 'node apply-storyforge-startup-compat-v5.js && node apply-storyforge-brain-engine-v3.js && node apply-storyforge-cloudflare-ai-v1.js && node --test && node apply-storyforge-server-engine-v6.js'
    }
  };
  const patched = JSON.parse(patchPackageJson(JSON.stringify(pkg)));
  assert.equal(patched.scripts.prestart, pkg.scripts.prestart, 'volume repair must not rewrite npm prestart');
  assert.match(patched.scripts.pretest, /apply-storyforge-volume-repair-v1\.js/);
  assert.ok(!patched.scripts.start.includes('apply-storyforge-cloudflare-ai-v1.js'));
  assert.ok(!patched.scripts.test.includes('apply-storyforge-cloudflare-ai-v1.js'));
  assert.ok(patched.scripts.start.includes('apply-storyforge-server-engine-v6.js'));
  assert.ok(patched.scripts.test.includes('node --test'));
});

test('installer applies atomically and is idempotent in a repository-shaped fixture', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storyforge-volume-v1-'));
  try {
    fs.mkdirSync(path.join(root, 'public'), { recursive: true });
    fs.mkdirSync(path.join(root, 'core'), { recursive: true });
    fs.writeFileSync(path.join(root, 'apply-storyforge-server-engine-v6.js'), `const submission = String.raw\`${oldRequest}\`;`);
    const workerMarkup = `<option value="1">1 worker — safer, slower</option>
          <option value="2" selected>2 workers — recommended</option>
          <option value="3">3 workers — higher provider load</option>`;
    fs.writeFileSync(path.join(root, 'public/storyforge-continuity.js'), [
      "'use strict';", '(() => {', '  const POLL_INTERVAL_MS = 10000;',
      "  const reference = '<input id=\"storyCharacterReference\" type=\"checkbox\" checked style=\"width:auto;margin-top:3px\">';",
      `  const workers = \`${workerMarkup}\`;`,
      '  const first = Number(config.videoWorkers) || 2;', '  const second = Number(config.videoWorkers) || 2;', '})();'
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'core/storyforge-brain-engine.js'), [
      "const providerMode = String(process.env.STORYFORGE_PLANNER_PROVIDER || 'auto').trim().toLowerCase();",
      'const strictPoloMode = strictPolo || providerMode === \'polo\';',
      'const explicitBrainMode = [\'quick\', \'strong\'].includes(request.brainMode);',
      '    const shouldUsePolo = poloBrain && poloBrain.configured &&',
      "      (strictPoloMode || (!explicitBrainMode && !['agnes', 'legacy'].includes(providerMode)));"
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: {
      prestart: 'node existing-startup-repairs.js', start: 'node server.js',
      pretest: 'node existing-test-repairs.js', test: 'node --test'
    } }));

    const first = applyVolumeRepairV1(root);
    assert.deepEqual(first.sort(), [
      'apply-storyforge-server-engine-v6.js', 'core/storyforge-brain-engine.js',
      'package.json', 'public/storyforge-continuity.js'
    ]);
    assert.deepEqual(applyVolumeRepairV1(root), []);
    assert.match(fs.readFileSync(path.join(root, 'apply-storyforge-server-engine-v6.js'), 'utf8'), /images: job\.referenceImages/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
