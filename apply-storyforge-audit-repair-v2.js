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
  // POLO is the preferred automatic planner; Agnes remains the planning recovery path.
  // This audit installer must not rewrite tests to force Agnes-only default routing.
  const required = [
    "test('POLO is the primary planner when configured and prevents Agnes planning calls'",
    "test('POLO failure falls back to the existing Agnes supervisor and records why'",
    "test('strict POLO mode never falls back to Agnes, even when the UI requests Strong Brain'"
  ];
  const missing = required.filter(anchor => !source.includes(anchor));
  if (missing.length) {
    throw new Error(`${MARKER}: expected POLO auto-planning and Agnes recovery tests were not found. No files were changed.`);
  }
  if (source.includes('configured POLO is not used automatically; Agnes Quick Brain remains the default planner')) {
    throw new Error(`${MARKER}: stale Agnes-only planner tests were detected. Restore the tracked brain-engine test file before running this installer.`);
  }
  return source;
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
    // Render's launcher already runs apply-storyforge-brain-engine-v3.js as
    // an ordered startup step. Do not force that installer into npm's start
    // string, because the launcher intentionally replaces the legacy inline chain.
    if (label === 'scripts.start' && value.includes('node storyforge-render-start.js')) {
      return value;
    }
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

  // Render startup is owned by storyforge-render-start.js. Do not create npm's
  // prestart lifecycle here: it would run the repair chain a second time before
  // npm start and can cause failed/restarting deployments.
  delete pkg.scripts.prestart;
  pkg.scripts.pretest = appendCommand(pkg.scripts.pretest, V2_COMMAND, 'scripts.pretest');

  let start = String(pkg.scripts.start || '');
  // Render's launcher runs Server Engine v6 and the MP4 installer itself.
  // Do not require those individual commands inside scripts.start when the
  // launcher is the configured entry point.
  const renderLauncherOwnsStartup = start.includes('node storyforge-render-start.js');
  if (!renderLauncherOwnsStartup && !start.includes(MP4_COMMAND)) {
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
