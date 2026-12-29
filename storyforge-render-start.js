'use strict';

// Render startup guard: run every repository repair step visibly and fail fast,
// then launch server.js as the actual Node entry point so its HTTP listener starts.
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = __dirname;
const STARTUP_STEPS = [
  'apply-storyforge-main-repair-v1.js',
  'apply-storyforge-production-reliability-v4.js',
  'apply-storyforge-volume-repair-v1.js',
  'apply-storyforge-audit-repair-v2.js',
  'repair-storyforge-mp4-installer-v2.js',
  'apply-storyforge-startup-compat-v5.js',
  'apply-storyforge-brain-engine-v3.js',
  'apply-storyforge-server-engine-v6.js',
  'apply-storyforge-unlimited-mp4-v1.js'
];

for (const script of STARTUP_STEPS) {
  console.log('[StoryForge boot] Running ' + script);
  const result = spawnSync(process.execPath, [path.join(ROOT, script)], {
    cwd: ROOT,
    env: process.env,
    stdio: 'inherit',
    timeout: 120000
  });
  if (result.error) {
    console.error('[StoryForge boot] ' + script + ' could not complete: ' + result.error.message);
    process.exit(1);
  }
  if (result.signal || result.status !== 0) {
    console.error('[StoryForge boot] Startup stopped at ' + script +
      ' (status=' + result.status + ', signal=' + result.signal + ').');
    process.exit(result.status || 1);
  }
}

const port = Number(process.env.PORT) || 3000;
console.log('[StoryForge boot] All repair steps completed. Starting HTTP server on port ' + port + '.');
const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  cwd: ROOT,
  env: process.env,
  stdio: 'inherit'
});

let shuttingDown = false;
function stop(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (server.exitCode === null && server.signalCode === null) server.kill(signal);
}
process.once('SIGTERM', () => stop('SIGTERM'));
process.once('SIGINT', () => stop('SIGINT'));
server.once('error', error => {
  console.error('[StoryForge boot] Could not launch server.js:', error.message);
  process.exit(1);
});
server.once('exit', (code, signal) => {
  if (signal) {
    console.error('[StoryForge boot] HTTP server stopped by ' + signal + '.');
    process.exit(1);
  }
  process.exit(code === null ? 1 : code);
});
