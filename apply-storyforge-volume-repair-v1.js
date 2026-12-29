'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const MARKER = 'STORYFORGE_VOLUME_REPAIR_V1';

function replaceUnique(source, search, replacement, label) {
  const first = source.indexOf(search);
  if (first < 0) {
    throw new Error(`${MARKER}: could not find ${label}; no files were changed.`);
  }
  if (source.indexOf(search, first + search.length) >= 0) {
    throw new Error(`${MARKER}: found duplicate ${label}; no files were changed.`);
  }
  return source.slice(0, first) + replacement + source.slice(first + search.length);
}

function patchVideoEngineInstaller(source) {
  if (source.includes(MARKER)) return source;

  const oldRequest = "body: JSON.stringify({ model: MODEL, prompt: job.prompt, mode: 'text', seconds: String(job.seconds), size: '720P', aspect_ratio: job.aspectRatio })";
  const newRequest = [
    'body: JSON.stringify({',
    '        model: MODEL,',
    '        prompt: job.prompt,',
    `        // ${MARKER}: preserve shared character references through the v6 submission worker.`,
    "        mode: Array.isArray(job.referenceImages) && job.referenceImages.length > 0 ? 'reference' : 'text',",
    '        ...(Array.isArray(job.referenceImages) && job.referenceImages.length > 0',
    '          ? { images: job.referenceImages.slice(0, 5) }',
    '          : {}),',
    '        seconds: String(job.seconds), size: \'720P\', aspect_ratio: job.aspectRatio',
    '      })'
  ].join('\n');

  return replaceUnique(source, oldRequest, newRequest, 'the v6 text-only video request');
}

function patchContinuityUi(source) {
  if (source.includes(`${MARKER}_UI`)) return source;
  let result = source;

  result = replaceUnique(
    result,
    '<input id="storyCharacterReference" type="checkbox" checked style="width:auto;margin-top:3px">',
    '<input id="storyCharacterReference" type="checkbox" style="width:auto;margin-top:3px">',
    'the default character-reference checkbox'
  );

  const workerOptionsPattern = /<option value="1">1 worker — safer, slower<\/option>\s*<option value="2" selected>2 workers — recommended<\/option>\s*<option value="3">3 workers — higher provider load<\/option>/g;
  const workerMatches = [...result.matchAll(workerOptionsPattern)];
  if (workerMatches.length !== 1) {
    throw new Error(`${MARKER}: expected one default video worker selection, found ${workerMatches.length}; no files were changed.`);
  }
  result = result.replace(workerOptionsPattern,
    '<option value="1" selected>1 worker — safer for free-tier rate limits</option>\n          <option value="2">2 workers — faster when the provider allows</option>\n          <option value="3">3 workers — higher provider load</option>');

  const fallback = 'Number(config.videoWorkers) || 2';
  const fallbackCount = result.split(fallback).length - 1;
  if (fallbackCount !== 2) {
    throw new Error(`${MARKER}: expected two video-worker fallbacks, found ${fallbackCount}; no files were changed.`);
  }
  result = result.replaceAll(fallback, 'Number(config.videoWorkers) || 1');

  const markerAnchor = "  const POLL_INTERVAL_MS = 10000;";
  result = replaceUnique(
    result,
    markerAnchor,
    `${markerAnchor}\n  // ${MARKER}_UI: conservative defaults preserve free-tier video capacity.`,
    'the continuity UI initialization marker'
  );
  return result;
}

function patchBrainEngine(source) {
  const plannerMarker = `${MARKER}_PLANNER`;
  const autoBlock = [
    "    const shouldUsePolo = poloBrain && poloBrain.configured &&",
    "      (strictPoloMode || (!explicitBrainMode && !['agnes', 'legacy'].includes(providerMode)));"
  ].join('\n');
  const preferredBlock = `    // ${plannerMarker}: prefer POLO in automatic mode when configured; Agnes remains the recovery path.\n${autoBlock}`;
  const oldMarkedBlock = `    // ${plannerMarker}: keep StoryForge on Agnes unless an alternate planner is explicitly selected.\n    const shouldUsePolo = poloBrain && poloBrain.configured && strictPoloMode;`;
  const oldUnmarkedBlock = "    const shouldUsePolo = poloBrain && poloBrain.configured && strictPoloMode;";
  if (source.includes(preferredBlock)) return source;
  if (source.includes(oldMarkedBlock)) return source.replace(oldMarkedBlock, preferredBlock);
  if (source.includes(oldUnmarkedBlock)) return source.replace(oldUnmarkedBlock, preferredBlock);
  if (source.includes(autoBlock)) return source.replace(autoBlock, preferredBlock);
  throw new Error(`${MARKER}: could not locate planner routing block; no files were changed.`);
}
function removeRetiredCloudflareInstaller(script) {
  return String(script || '')
    .replace('node apply-storyforge-cloudflare-ai-v1.js && ', '')
    .replace(' && node apply-storyforge-cloudflare-ai-v1.js', '');
}

function patchPackageJson(source) {
  const pkg = JSON.parse(source);
  pkg.scripts = pkg.scripts || {};
  for (const key of ['start', 'test']) {
    pkg.scripts[key] = removeRetiredCloudflareInstaller(pkg.scripts[key]);
  }
  const installer = 'node apply-storyforge-volume-repair-v1.js';
  // The Render launcher runs this installer directly. Never require or recreate
  // npm's prestart lifecycle, which would cause duplicate startup execution.
  const testScript = String(pkg.scripts.pretest || '');
  if (!testScript) {
    throw new Error(`${MARKER}: package.json is missing scripts.pretest; no files were changed.`);
  }
  if (!testScript.includes(installer)) {
    pkg.scripts.pretest = `${testScript} && ${installer}`;
  }
  return `${JSON.stringify(pkg, null, 2)}\n`;
}
function atomicWrite(file, content) {
  const temporary = `${file}.${MARKER}.tmp`;
  fs.writeFileSync(temporary, content, 'utf8');
  fs.renameSync(temporary, file);
}

function applyVolumeRepairV1(root = ROOT) {
  const targets = [
    ['apply-storyforge-server-engine-v6.js', patchVideoEngineInstaller],
    ['public/storyforge-continuity.js', patchContinuityUi],
    ['core/storyforge-brain-engine.js', patchBrainEngine],
    ['package.json', patchPackageJson]
  ];

  const staged = [];
  for (const [relative, transform] of targets) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file)) {
      throw new Error(`${MARKER}: required file is missing: ${relative}; no files were changed.`);
    }
    const before = fs.readFileSync(file, 'utf8');
    const after = transform(before);
    if (relative.endsWith('.js')) new vm.Script(after, { filename: relative });
    if (relative === 'package.json') JSON.parse(after);
    if (before !== after) staged.push({ file, relative, before, after });
  }

  // All target transformations are prepared and syntax-checked before any write.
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
    const changed = applyVolumeRepairV1();
    console.log(changed.length
      ? `[StoryForge] Volume repair v1 applied to: ${changed.join(', ')}`
      : '[StoryForge] Volume repair v1 is already installed.');
  } catch (error) {
    console.error(`[StoryForge] Volume repair v1 stopped safely: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  MARKER,
  replaceUnique,
  patchVideoEngineInstaller,
  patchContinuityUi,
  patchBrainEngine,
  patchPackageJson,
  applyVolumeRepairV1
};
