'use strict';

// Adds Server Engine v6's exact generation-limit declaration to the MP4
// installer's supported anchors. Runs automatically from npm prestart/pretest.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const FILE = path.join(ROOT, 'apply-storyforge-unlimited-mp4-v1.js');
const START = '  const generationLimitAnchors = [';
const END = '  ];';
const V6_SIGNATURE = 'const configuredGenerationLimit = Number(process.env.STORYFORGE_GENERATION_LIMIT);';

function patchInstallerSource(source) {
  if (source.includes(V6_SIGNATURE)) return source;

  const originalBlock = [
    '  const generationLimitAnchors = [',
    "    'const GENERATION_LIMIT = 3;',",
    "    'const GENERATION_LIMIT = 12; // Up to 10 scene clips plus room for retries/new standalone clips per hour.'",
    '  ];'
  ].join('\n');

  const v6Anchor = [
    '    [',
    "      '// The Studio supports up to 10 scene clips per story; retain a bounded hourly cap with room for retries.',",
    '      "const configuredGenerationLimit = Number(process.env.STORYFORGE_GENERATION_LIMIT);",',
    "      'const GENERATION_LIMIT = Number.isInteger(configuredGenerationLimit) && configuredGenerationLimit >= 1',",
    "      '  ? Math.min(30, configuredGenerationLimit) : 12;',",
    "      'const GENERATION_WINDOW_MS = 60 * 60 * 1000;'",
    "    ].join('\\n')"
  ].join('\n');

  if (source.indexOf(originalBlock) < 0 || source.indexOf(originalBlock, source.indexOf(originalBlock) + originalBlock.length) >= 0) {
    throw new Error('Could not uniquely locate the expected generationLimitAnchors block. No files were changed.');
  }
  const updated = source.replace(originalBlock, [
    '  const generationLimitAnchors = [',
    "    'const GENERATION_LIMIT = 3;',",
    "    'const GENERATION_LIMIT = 12; // Up to 10 scene clips plus room for retries/new standalone clips per hour.',",
    v6Anchor,
    '  ];'
  ].join('\n'));

  if (updated === source || !updated.includes(V6_SIGNATURE)) {
    throw new Error('Could not add the Server Engine v6 generation-limit anchor. No files were changed.');
  }
  new vm.Script(updated, { filename: 'apply-storyforge-unlimited-mp4-v1.js' });
  return updated;
}

function applyRepair(root = ROOT) {
  const target = path.join(root, 'apply-storyforge-unlimited-mp4-v1.js');
  if (!fs.existsSync(target)) {
    throw new Error('Required file apply-storyforge-unlimited-mp4-v1.js was not found in the repository root.');
  }
  const before = fs.readFileSync(target, 'utf8');
  const after = patchInstallerSource(before);
  if (before === after) return { changed: false, file: path.relative(root, target) };

  const temporary = `${target}.v6-compat.tmp`;
  fs.writeFileSync(temporary, after, 'utf8');
  fs.renameSync(temporary, target);
  return { changed: true, file: path.relative(root, target) };
}

if (require.main === module) {
  try {
    const result = applyRepair();
    console.log(result.changed
      ? '[StoryForge] MP4 installer compatibility for Server Engine v6 applied.'
      : '[StoryForge] MP4 installer compatibility for Server Engine v6 is already present.');
  } catch (error) {
    console.error('[StoryForge] MP4 v6 compatibility repair stopped safely: ' + error.message);
    process.exitCode = 1;
  }
}

module.exports = { V6_SIGNATURE, patchInstallerSource, applyRepair };
