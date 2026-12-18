'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const MARKER = 'STORYFORGE_AUDIT_REPAIR_V2';
const V2_COMMAND = 'node apply-storyforge-audit-repair-v2.js';
const MP4_COMMAND = 'node apply-storyforge-unlimited-mp4-v1.js';

function replaceExactlyOnce(source, before, after, label) {
  const first = source.indexOf(before);
  if (first < 0) throw new Error(`${MARKER}: could not find ${label}. No files were changed.`);
  if (source.indexOf(before, first + before.length) >= 0) {
    throw new Error(`${MARKER}: found multiple ${label} anchors. No files were changed.`);
  }
  return source.slice(0, first) + after + source.slice(first + before.length);
}

function patchBrainEngineTests(source) {
  if (source.includes(MARKER)) return source;

  const firstStart = "test('POLO is the primary planner when configured and prevents Agnes planning calls'";
  const secondStart = "test('POLO failure falls back to the existing Agnes supervisor and records why'";
  const strictStart = "test('strict POLO mode never falls back to Agnes, even when the UI requests Strong Brain'";
  const firstIndex = source.indexOf(firstStart);
  const secondIndex = source.indexOf(secondStart);
  const strictIndex = source.indexOf(strictStart);
  if (firstIndex < 0 || secondIndex < 0 || strictIndex < 0 || !(firstIndex < secondIndex && secondIndex < strictIndex)) {
    throw new Error(`${MARKER}: could not locate the two outdated POLO planner tests. No files were changed.`);
  }
  if (source.indexOf(firstStart, firstIndex + firstStart.length) >= 0 ||
      source.indexOf(secondStart, secondIndex + secondStart.length) >= 0 ||
      source.indexOf(strictStart, strictIndex + strictStart.length) >= 0) {
    throw new Error(`${MARKER}: the POLO planner test anchors are ambiguous. No files were changed.`);
  }

  const tests = String.raw`// ${MARKER}: POLO is opt-in; default planning follows the configured Agnes Quick/Strong path.
async function withPlannerProvider(provider, callback) {
  const previous = process.env.STORYFORGE_PLANNER_PROVIDER;
  const previousStrict = process.env.STORYFORGE_POLO_STRICT_MODE;
  process.env.STORYFORGE_PLANNER_PROVIDER = provider;
  delete process.env.STORYFORGE_POLO_STRICT_MODE;
  try {
    return await callback();
  } finally {
    if (previous === undefined) delete process.env.STORYFORGE_PLANNER_PROVIDER;
    else process.env.STORYFORGE_PLANNER_PROVIDER = previous;
    if (previousStrict === undefined) delete process.env.STORYFORGE_POLO_STRICT_MODE;
    else process.env.STORYFORGE_POLO_STRICT_MODE = previousStrict;
  }
}

test('configured POLO is not used automatically; Agnes Quick Brain remains the default planner', async () => {
  let poloCalls = 0;
  let strongCalls = 0;
  let quickCalls = 0;
  const result = await withPlannerProvider('auto', async () => {
    const engine = makeEngine({
      poloBrain: {
        configured: true,
        run: async () => { poloCalls += 1; throw new Error('POLO should not be selected by default.'); }
      },
      callChat: async () => { quickCalls += 1; return JSON.stringify(makePlan(2)); },
      strongBrain: async () => { strongCalls += 1; return makePlan(2); }
    });
    return engine.run({ storyIdea: 'Aarav finds a map.', sceneCount: 2 });
  });

  assert.equal(poloCalls, 0);
  assert.equal(strongCalls, 0);
  assert.equal(quickCalls, 1);
  assert.equal(result.agentReport.brainEngine.selected, 'quick');
});

test('POLO is used only when explicitly selected in provider configuration', async () => {
  let poloCalls = 0;
  let strongCalls = 0;
  let quickCalls = 0;
  const expected = {
    ...makePlan(2),
    agentReport: {
      polo: { provider: 'kira_chunked', planningStrategy: 'one bible plus scene requests' },
      supervisor: { role: 'POLO Review Council', status: 'approved' }
    }
  };
  const result = await withPlannerProvider('polo', async () => {
    const engine = makeEngine({
      poloBrain: {
        configured: true,
        run: async input => {
          poloCalls += 1;
          assert.equal(input.sceneCount, 2);
          return expected;
        }
      },
      callChat: async () => { quickCalls += 1; return JSON.stringify(makePlan(2)); },
      strongBrain: async () => { strongCalls += 1; return makePlan(2); }
    });
    return engine.run({ storyIdea: 'Aarav finds a map.', sceneCount: 2 });
  });

  assert.equal(poloCalls, 1);
  assert.equal(strongCalls, 0);
  assert.equal(quickCalls, 0);
  assert.equal(result.agentReport.brainEngine.selected, 'polo');
  assert.equal(result.agentReport.brainEngine.authority, 'polo-primary');
  assert.equal(result.agentReport.mode, 'polo-primary-chunked');
  assert.equal(result.scenePrompts.length, 2);
});

`;
  const afterFirst = source.slice(0, firstIndex) + tests + source.slice(strictIndex);
  return afterFirst;
}

function patchStudioHtml(source) {
  if (source.includes('A story can contain multiple scenes, and StoryForge assembles the completed clips into one movie.')) return source;
  return replaceExactlyOnce(
    source,
    'Choose one 4-, 8-, or 12-second clip. Longer multi-clip story assembly is not connected yet.',
    'Choose a duration for each scene (4, 8, or 12 seconds). A story can contain multiple scenes, and StoryForge assembles the completed clips into one movie.',
    'outdated single-clip Studio help text'
  );
}

function appendCommand(script, command, label) {
  const value = String(script || '').trim();
  if (!value) throw new Error(`${MARKER}: package.json is missing ${label}.`);
  if (value.includes(command)) return value;
  return `${value} && ${command}`;
}


function patchBrainEngineInstaller(source) {
  const brainMarker = `${MARKER}_BRAIN_ENGINE_STARTUP`;
  if (source.includes(brainMarker)) return source;
  const start = source.indexOf('function patchPackageJson(source) {');
  const end = source.indexOf('\nfunction atomicWrite(', start);
  if (start < 0 || end < 0 || end <= start) {
    throw new Error(`${MARKER}: could not locate the Dual-Brain v3 package-script overwrite. No files were changed.`);
  }
  const replacement = String.raw`function patchPackageJson(source) {
  const pkg = JSON.parse(source);
  pkg.scripts = pkg.scripts || {};
  // ${brainMarker}: preserve the complete startup/test chain instead of replacing it.
  const brainCommand = 'node apply-storyforge-brain-engine-v3.js';
  function ensureBeforeAnchor(current, anchors, label) {
    const value = String(current || '').trim();
    if (!value) throw new Error('Dual-Brain v3 cannot update missing package.json ' + label + '.');
    const anchor = anchors.find(item => value.includes(item));
    if (!anchor) throw new Error('Dual-Brain v3 could not find a safe insertion point in package.json ' + label + '.');
    const commandIndex = value.indexOf(brainCommand);
    const anchorIndex = value.indexOf(anchor);
    if (commandIndex >= 0) {
      if (commandIndex >= anchorIndex) throw new Error('Dual-Brain v3 found an invalid command order in package.json ' + label + '.');
      return value;
    }
    return value.slice(0, anchorIndex) + brainCommand + ' && ' + value.slice(anchorIndex);
  }
  pkg.scripts.start = ensureBeforeAnchor(pkg.scripts.start, ['node apply-storyforge-server-engine-v6.js', 'node server.js'], 'scripts.start');
  pkg.scripts.test = ensureBeforeAnchor(pkg.scripts.test, ['node --test'], 'scripts.test');
  return JSON.stringify(pkg, null, 2) + '\n';
}
`;
  return source.slice(0, start) + replacement + source.slice(end);
}

function patchPackageJson(source) {
  const pkg = JSON.parse(source);
  pkg.dependencies = pkg.dependencies || {};
  pkg.dependencies['ffmpeg-static'] = '5.3.0';
  pkg.scripts = pkg.scripts || {};

  pkg.scripts.prestart = appendCommand(pkg.scripts.prestart, V2_COMMAND, 'scripts.prestart');
  pkg.scripts.pretest = appendCommand(pkg.scripts.pretest, V2_COMMAND, 'scripts.pretest');

  let start = String(pkg.scripts.start || '');
  if (!start.includes(MP4_COMMAND)) {
    const anchor = 'node apply-storyforge-server-engine-v6.js && node server.js';
    if (!start.includes(anchor)) {
      throw new Error(`${MARKER}: scripts.start must run Server Engine v6 before server.js. No files were changed.`);
    }
    start = start.replace(anchor, `node apply-storyforge-server-engine-v6.js && ${MP4_COMMAND} && node server.js`);
  }
  pkg.scripts.start = start;

  let test = String(pkg.scripts.test || '');
  if (!test.includes(MP4_COMMAND)) {
    const anchor = 'node apply-storyforge-server-engine-v6.js';
    if (!test.includes(anchor)) {
      throw new Error(`${MARKER}: scripts.test must include Server Engine v6. No files were changed.`);
    }
    test = appendCommand(test, MP4_COMMAND, 'scripts.test');
  }
  pkg.scripts.test = test;
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function atomicWrite(file, content) {
  const temporary = `${file}.${MARKER}.tmp`;
  fs.writeFileSync(temporary, content, 'utf8');
  fs.renameSync(temporary, file);
}

function applyAuditRepairV2(root = ROOT) {
  const targets = [
    ['tests/brain-engine-v3.test.js', patchBrainEngineTests],
    ['public/studio.html', patchStudioHtml],
    ['apply-storyforge-brain-engine-v3.js', patchBrainEngineInstaller],
    ['package.json', patchPackageJson]
  ];
  const staged = [];
  for (const [relative, transform] of targets) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file)) throw new Error(`${MARKER}: required file is missing: ${relative}. No files were changed.`);
    const before = fs.readFileSync(file, 'utf8');
    const after = transform(before);
    if (relative.endsWith('.js')) new vm.Script(after, { filename: relative });
    if (relative === 'package.json') JSON.parse(after);
    if (before !== after) staged.push({ file, relative, before, after });
  }

  // Validate the actual MP4 installer and merger are present before committing changes.
  const brainInstaller = path.join(root, 'apply-storyforge-brain-engine-v3.js');
  const mp4Installer = path.join(root, 'apply-storyforge-unlimited-mp4-v1.js');
  const merger = path.join(root, 'core', 'storyforge-video-merger.js');
  if (!fs.existsSync(brainInstaller) || !fs.existsSync(mp4Installer) || !fs.existsSync(merger)) {
    throw new Error(`${MARKER}: the MP4 installer or merger module is missing. No files were changed.`);
  }
  const stagedBrain = staged.find(item => item.relative === 'apply-storyforge-brain-engine-v3.js');
  const brainSource = stagedBrain ? stagedBrain.after : fs.readFileSync(brainInstaller, 'utf8');
  if (!brainSource.includes(`${MARKER}_BRAIN_ENGINE_STARTUP`)) {
    throw new Error(`${MARKER}: Dual-Brain v3 still has the package-script overwrite. No files were changed.`);
  }
  new vm.Script(brainSource, { filename: 'apply-storyforge-brain-engine-v3.js' });

  const mp4Source = fs.readFileSync(mp4Installer, 'utf8');
  if (!mp4Source.includes('const generationLimitAnchors = [') || !mp4Source.includes("STORYFORGE_GENERATION_LIMIT ?? '12'")) {
    throw new Error(`${MARKER}: the MP4 installer is not the repaired version that supports the continuity 12-request cap. No files were changed.`);
  }
  new vm.Script(mp4Source, { filename: 'apply-storyforge-unlimited-mp4-v1.js' });

  const committed = [];
  try {
    for (const item of staged) {
      atomicWrite(item.file, item.after);
      committed.push(item);
    }
  } catch (error) {
    for (const item of committed.reverse()) {
      try { atomicWrite(item.file, item.before); } catch {}
    }
    throw error;
  }
  return staged.map(item => item.relative);
}

if (require.main === module) {
  try {
    const changed = applyAuditRepairV2();
    console.log(changed.length
      ? `[StoryForge] Audit repair v2 applied to: ${changed.join(', ')}`
      : '[StoryForge] Audit repair v2 is already installed.');
  } catch (error) {
    console.error(`[StoryForge] Audit repair v2 stopped safely: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { MARKER, patchBrainEngineTests, patchStudioHtml, patchBrainEngineInstaller, patchPackageJson, applyAuditRepairV2 };
