'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const MARKER = 'STORYFORGE_STARTUP_COMPATIBILITY_V5';
const V4_MARKER = 'STORYFORGE_SUPERVISOR_JSON_RECOVERY_V4';

function patchPlanningInstaller(source) {
  if (source.includes(MARKER)) return source;
  const anchor = 'function patchSupervisor(source) {\n  if ( source.includes(MARKER) ) return source;';
  // Current installer uses the planning marker as its idempotence guard; inject compatibility after it.
  const currentAnchor = 'function patchSupervisor(source) {\n  if (source.includes(MARKER)) return source;';
  if (!source.includes(currentAnchor)) throw new Error('Startup compatibility v5 could not locate patchSupervisor. No files changed.');
  const replacement = currentAnchor + `\n  // ${MARKER}: v4 already provides equivalent bounded JSON recovery in this supervisor.\n  if (source.includes('${V4_MARKER}')) return source;`;
  return source.replace(currentAnchor, replacement);
}


function patchPackageJson(source) {
  const pkg = JSON.parse(source);
  pkg.scripts = pkg.scripts || {};
  const compat = 'node apply-storyforge-startup-compat-v5.js && ';
  for (const key of ['start', 'test']) {
    const value = String(pkg.scripts[key] || '');
    if (!value.includes('apply-storyforge-startup-compat-v5.js')) pkg.scripts[key] = compat + value;
  }
  return JSON.stringify(pkg, null, 2) + '\n';
}

function applyStartupCompatibilityV5(root = ROOT) {
  const installerPath = path.join(root, 'apply-story-planning-repair.js');
  const packagePath = path.join(root, 'package.json');
  if (!fs.existsSync(installerPath) || !fs.existsSync(packagePath)) throw new Error('Startup compatibility v5 requires apply-story-planning-repair.js and package.json.');
  const installerBefore = fs.readFileSync(installerPath, 'utf8');
  const packageBefore = fs.readFileSync(packagePath, 'utf8');
  const installerAfter = patchPlanningInstaller(installerBefore);
  const packageAfter = patchPackageJson(packageBefore);
  new vm.Script(installerAfter, { filename: 'apply-story-planning-repair.js' });
  JSON.parse(packageAfter);
  for (const [file, content, before] of [[installerPath, installerAfter, installerBefore], [packagePath, packageAfter, packageBefore]]) {
    if (content === before) continue;
    const tmp = file + '.compat-v5-tmp';
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
  }
  return { installerChanged: installerAfter !== installerBefore, packageChanged: packageAfter !== packageBefore };
}


if (require.main === module) {
  try {
    const result = applyStartupCompatibilityV5();
    console.log(result.installerChanged || result.packageChanged ? '[StoryForge] Startup compatibility v5 applied.' : '[StoryForge] Startup compatibility v5 already installed.');
  } catch (error) {
    console.error('[StoryForge] Startup compatibility v5 stopped safely: ' + error.message);
    process.exitCode = 1;
  }
}


module.exports = { MARKER, patchPlanningInstaller, patchPackageJson, applyStartupCompatibilityV5 };
