'use strict';

const { spawn } = require('node:child_process');

const port = 42000 + Math.floor(Math.random() * 20000);
const child = spawn(process.execPath, ['storyforge-render-start.js'], {
  cwd: process.cwd(),
  env: { ...process.env, PORT: String(port) },
  stdio: ['ignore', 'pipe', 'pipe']
});

let output = '';
let startupSeen = false;
let stopping = false;
let settled = false;
let timer;

function finish(error) {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  if (error) {
    console.error(output);
    console.error(error.message);
    process.exitCode = 1;
  } else {
    console.log('[StoryForge smoke] Render launcher completed all repair steps and the HTTP server started.');
  }
}

function capture(chunk) {
  const text = chunk.toString();
  output += text;
  if (!startupSeen && output.includes('StoryForge running on port ' + port)) {
    startupSeen = true;
    if (!stopping) {
      stopping = true;
      child.kill('SIGTERM');
    }
  }
}

child.stdout.on('data', capture);
child.stderr.on('data', capture);
child.once('error', error => finish(new Error('Could not start Render launcher: ' + error.message)));
child.once('exit', (code, signal) => {
  if (!startupSeen) {
    finish(new Error('Render launcher exited before the HTTP server became ready (code=' + code + ', signal=' + signal + ').'));
    return;
  }
  if (code !== 0) {
    finish(new Error('Render launcher did not shut down cleanly after the smoke test (code=' + code + ', signal=' + signal + ').'));
    return;
  }
  finish();
});

timer = setTimeout(() => {
  child.kill('SIGTERM');
  finish(new Error('Render launcher smoke test timed out before the HTTP server became ready.'));
}, 45000);
