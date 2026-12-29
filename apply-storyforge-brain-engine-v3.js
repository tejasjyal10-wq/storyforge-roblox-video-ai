'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const MARKER = 'STORYFORGE_DUAL_BRAIN_ENGINE_V3';

function replaceOnce(source, search, replacement, label) {
  const first = source.indexOf(search);
  if (first < 0) throw new Error(`Dual-Brain v3 installer could not find ${label}. No files were changed.`);
  if (source.indexOf(search, first + search.length) >= 0) {
    throw new Error(`Dual-Brain v3 installer found duplicate ${label}. No files were changed.`);
  }
  return source.slice(0, first) + replacement + source.slice(first + search.length);
}

function patchApi(source) {
  if (source.includes(MARKER)) return source;
  if (!source.includes('STORYFORGE_PLANNING_RESILIENCE_V1')) {
    throw new Error('The persisted story-planning repair is not installed. Run the current continuity installer before Dual-Brain v3. No files were changed.');
  }
  if (source.includes('STORYFORGE_DUAL_BRAIN_ENGINE_V1')) {
    throw new Error('A v1 Dual-Brain patch is already present. This v3 installer will not stack a second brain router over it. No files were changed.');
  }

  let result = replaceOnce(
    source,
    "const { MasterProductionSupervisor } = require('../agents/master-production-supervisor');",
    "const { MasterProductionSupervisor } = require('../agents/master-production-supervisor');\nconst { createStoryForgeBrainEngine } = require('./storyforge-brain-engine');\nconst { createPoloPlanningAdapter } = require('./polo-planning-adapter');\n// " + MARKER + ": POLO primary planning, Agnes recovery, scoped memory and validation.",
    'brain engine import'
  );

  const supervisorBlock = `  const productionSupervisor = new MasterProductionSupervisor({
    callChat,
    parseJson: parseModelJson,
    normalizePlan,
    model: plannerModel,
    sceneConcurrency: 3
  });`;
  const supervisorWithEngine = `${supervisorBlock}\n\n  // ${MARKER}: POLO directs story planning; the existing Agnes supervisor is the recovery path.\n  const poloBrain = createPoloPlanningAdapter({ normalizePlan });\n  const brainEngine = createStoryForgeBrainEngine({\n    callChat, parseJson: parseModelJson, normalizePlan, model: plannerModel,\n    strongBrain: input => productionSupervisor.run(input),\n    poloBrain\n  });`;
  result = replaceOnce(result, supervisorBlock, supervisorWithEngine, 'production supervisor construction');

  result = replaceOnce(
    result,
    'run: input => productionSupervisor.run(input), plannerModel',
    'run: input => brainEngine.run(input), plannerModel',
    'saved planning job brain routing'
  );

  result = replaceOnce(
    result,
    "const audio = req.body?.audio && typeof req.body.audio === 'object' && !Array.isArray(req.body.audio) ? req.body.audio : {};",
    "const audio = req.body?.audio && typeof req.body.audio === 'object' && !Array.isArray(req.body.audio) ? req.body.audio : {};\n    const brainMode = ['auto', 'quick', 'strong'].includes(req.body?.brainMode) ? req.body.brainMode : 'auto';\n    const projectId = cleanText(req.body?.projectId || req.body?.seriesId || req.body?.seriesName, '', 100);",
    'background planning brain mode normalization'
  );
  result = replaceOnce(
    result,
    'request: { storyIdea, sceneCount, genres, visualStyle, characterMode, seconds, continuityLock, audio },',
    'request: { storyIdea, sceneCount, genres, visualStyle, characterMode, seconds, continuityLock, audio, brainMode, projectId },',
    'background planning brain mode pass-through'
  );

  result = replaceOnce(
    result,
    "const audio = req.body?.audio && typeof req.body.audio === 'object' ? req.body.audio : {};",
    "const audio = req.body?.audio && typeof req.body.audio === 'object' ? req.body.audio : {};\n    const brainMode = ['auto', 'quick', 'strong'].includes(req.body?.brainMode) ? req.body.brainMode : 'auto';\n    const projectId = cleanText(req.body?.projectId || req.body?.seriesId || req.body?.seriesName, '', 100);",
    'direct planning brain mode normalization'
  );
  result = replaceOnce(
    result,
    'const production = await productionSupervisor.run({',
    'const production = await brainEngine.run({',
    'direct planning brain routing'
  );
  result = replaceOnce(
    result,
    '        audio\n      });',
    '        audio,\n        brainMode,\n        projectId\n      });',
    'direct planning brain mode pass-through'
  );

  return result;
}

function patchPackageJson(source) {
  const pkg = JSON.parse(source);
  pkg.scripts = pkg.scripts || {};
  // Render's launcher owns the ordered startup pipeline. Preserve it rather than
  // replacing it with this installer's legacy inline server command.
  const renderLauncherOwnsStartup = String(pkg.scripts.start || '').includes('node storyforge-render-start.js');
  if (!renderLauncherOwnsStartup) {
    pkg.scripts.start = 'node apply-storyforge-brain-engine-v3.js && node server.js';
  }
  pkg.scripts.test = 'node apply-storyforge-brain-engine-v3.js && node --test';
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function atomicWrite(file, content) {
  const temporary = `${file}.brain-v3-tmp`;
  fs.writeFileSync(temporary, content, 'utf8');
  fs.renameSync(temporary, file);
}

function applyStoryForgeBrainEngineV3(root = ROOT) {
  if (path.resolve(root) === path.resolve(ROOT)) {
    // Apply the existing continuity and persisted-planning patches first.
    // This preserves the browser-independent planning job flow.
    const { applyContinuityPatches } = require('./apply-continuity-updates');
    applyContinuityPatches(root);
  }

  const apiFile = path.join(root, 'core', 'storyforge-continuity-api.js');
  const engineFile = path.join(root, 'core', 'storyforge-brain-engine.js');
  const adapterFile = path.join(root, 'core', 'polo-planning-adapter.js');
  const packageFile = path.join(root, 'package.json');
  for (const [file, relative] of [[apiFile, 'core/storyforge-continuity-api.js'], [engineFile, 'core/storyforge-brain-engine.js'], [adapterFile, 'core/polo-planning-adapter.js'], [packageFile, 'package.json']]) {
    if (!fs.existsSync(file)) throw new Error(`Dual-Brain v3 installer could not find ${relative}. No files were changed.`);
  }

  const apiBefore = fs.readFileSync(apiFile, 'utf8');
  const packageBefore = fs.readFileSync(packageFile, 'utf8');
  const apiAfter = patchApi(apiBefore);
  const packageAfter = patchPackageJson(packageBefore);

  // Validate all generated JavaScript / JSON before writing either file.
  new vm.Script(apiAfter, { filename: 'core/storyforge-continuity-api.js' });
  new vm.Script(fs.readFileSync(engineFile, 'utf8'), { filename: 'core/storyforge-brain-engine.js' });
  new vm.Script(fs.readFileSync(adapterFile, 'utf8'), { filename: 'core/polo-planning-adapter.js' });
  JSON.parse(packageAfter);

  if (apiBefore !== apiAfter) atomicWrite(apiFile, apiAfter);
  if (packageBefore !== packageAfter) atomicWrite(packageFile, packageAfter);
  return { apiChanged: apiBefore !== apiAfter, packageChanged: packageBefore !== packageAfter };
}

if (require.main === module) {
  try {
    const result = applyStoryForgeBrainEngineV3();
    console.log(result.apiChanged || result.packageChanged
      ? '[StoryForge] Dual-Brain v3 installed and startup/test scripts updated.'
      : '[StoryForge] Dual-Brain v3 is already installed.');
  } catch (error) {
    console.error(`[StoryForge] Dual-Brain v3 installation stopped safely: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { MARKER, patchApi, patchPackageJson, applyStoryForgeBrainEngineV3 };
