'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const MARKER = 'STORYFORGE_MAIN_REPAIR_V1';

function replaceOnce(source, search, replacement, label) {
  const first = source.indexOf(search);
  if (first < 0) {
    throw new Error(`${MARKER}: could not find ${label}; no repair files were changed.`);
  }
  if (source.indexOf(search, first + search.length) >= 0) {
    throw new Error(`${MARKER}: found duplicate ${label}; no repair files were changed.`);
  }
  return source.slice(0, first) + replacement + source.slice(first + search.length);
}

function patchServerEngineInstaller(source) {
  if (source.includes(MARKER)) return source;

  const oldAnchor = [
    '  let result = replaceOnce(',
    '    source,',
    "    'const GENERATION_LIMIT = 3;\\nconst GENERATION_WINDOW_MS = 60 * 60 * 1000;',"
  ].join('\n');

  const newAnchor = [
    '  // STORYFORGE_MAIN_REPAIR_V1: accept the generation limit after continuity updates.',
    '  const generationLimitPatterns = [',
    "    'const GENERATION_LIMIT = 3;\\nconst GENERATION_WINDOW_MS = 60 * 60 * 1000;',",
    "    'const GENERATION_LIMIT = 12; // Up to 10 scene clips plus room for retries/new standalone clips per hour.\\nconst GENERATION_WINDOW_MS = 60 * 60 * 1000;'",
    '  ];',
    '  const matchingGenerationLimits = generationLimitPatterns.filter(pattern => source.includes(pattern));',
    '  if (matchingGenerationLimits.length !== 1) {',
    "    throw new Error('Server Engine v6 expected exactly one supported generation-limit declaration. No files were changed.');",
    '  }',
    '',
    '  let result = replaceOnce(',
    '    source,',
    '    matchingGenerationLimits[0],'
  ].join('\n');

  return replaceOnce(source, oldAnchor, newAnchor, 'v6 generation-limit anchor');
}

function patchScheduler(source) {
  if (source.includes('STORYFORGE_SCHEDULER_STATS_V1')) return source;
  const oldBlock = [
    '    return {',
    '      scheduled: queuedCount,',
    '      active: this.active.size,'
  ].join('\n');
  const newBlock = [
    '    return {',
    '      // STORYFORGE_SCHEDULER_STATS_V1: scheduled is the accepted total; queued is the waiting subset.',
    '      scheduled: this.scheduled.size,',
    '      queued: queuedCount,',
    '      active: this.active.size,'
  ].join('\n');
  return replaceOnce(source, oldBlock, newBlock, 'scheduler lifecycle statistics');
}

function patchSchedulerTest(source) {
  if (source.includes('assert.equal(stats.queued, 0);')) return source;
  const anchors = [
    '  assert.equal(stats.scheduled, 2);\\n  assert.equal(stats.completed, 1);',
    '  assert.equal(stats.scheduled, 1);\\n  assert.equal(stats.completed, 1);'
  ];
  const anchor = anchors.find(candidate => source.includes(candidate));
  if (!anchor) {
    throw new Error(MARKER + ': could not find scheduler statistics regression assertion; no repair files were changed.');
  }
  const scheduledLine = anchor.match(/assert\\.equal\\(stats\\.scheduled, \\d+\\);/)[0];
  return replaceOnce(
    source,
    anchor,
    '  ' + scheduledLine + '\\n  assert.equal(stats.queued, 0);\\n  assert.equal(stats.completed, 1);',
    'scheduler statistics regression assertion'
  );
}

function patchCoreWorkflow(source) {
  if (source.includes('node --test core/pipeline-engine-integration.test.js')) return source;
  const oldBlock = [
    '      - name: Run Pipeline Engine Integration Tests',
    '        run: node --test core/pipeline-engine.integration.test.js || true'
  ].join('\n');
  const newBlock = [
    '      - name: Check JavaScript syntax',
    "        run: find . -type f -name '*.js' -not -path './node_modules/*' -print0 | xargs -0 -n1 node --check",
    '',
    '      - name: Run Pipeline Engine Integration Tests',
    '        run: node --test core/pipeline-engine-integration.test.js'
  ].join('\n');
  return replaceOnce(source, oldBlock, newBlock, 'core workflow integration-test command');
}

const REGRESSION_TEST = String.raw`'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { patchServer: patchContinuityServer } = require('../apply-continuity-updates');
const { applyServerGenerationEngineV6, MARKER } = require('../apply-storyforge-server-engine-v6');

test('server engine v6 supports the continuity installer generation limit and is idempotent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storyforge-server-v6-'));
  try {
    const sourceServer = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const alreadyPatchedByV6 = sourceServer.includes(MARKER);
    const continuityPatchedServer = alreadyPatchedByV6 ? sourceServer : patchContinuityServer(sourceServer);
    assert.match(continuityPatchedServer, /const GENERATION_LIMIT = 12;/);

    fs.writeFileSync(path.join(root, 'server.js'), continuityPatchedServer, 'utf8');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      scripts: { start: 'node server.js', test: 'node --test' }
    }, null, 2) + '\n', 'utf8');

    const first = applyServerGenerationEngineV6(root);
    assert.equal(first.serverChanged, !alreadyPatchedByV6);
    const patchedServer = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
    assert.ok(patchedServer.includes(MARKER));
    assert.match(patchedServer, /generationLimitPerHour: GENERATION_LIMIT/);
    assert.match(patchedServer, /serverSideProviderMonitoring: true/);

    const second = applyServerGenerationEngineV6(root);
    assert.deepEqual(second, { serverChanged: false, packageChanged: false });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
`;

function stageFile(root, relative, transform, staged) {
  const file = path.join(root, relative);
  if (!fs.existsSync(file)) {
    throw new Error(`${MARKER}: required file is missing: ${relative}; no repair files were changed.`);
  }
  const before = fs.readFileSync(file, 'utf8');
  const after = transform(before);
  if (relative.endsWith('.js')) new vm.Script(after, { filename: relative });
  if (relative === '.github/workflows/storyforge-core-tests.yml' && !after.includes('node --test core/pipeline-engine-integration.test.js')) {
    throw new Error(`${MARKER}: the core workflow did not pass validation; no repair files were changed.`);
  }
  if (before !== after) staged.push({ file, relative, before, after });
}

function applyMainRepairV1(root = ROOT) {
  const targets = [
    ['apply-storyforge-server-engine-v6.js', patchServerEngineInstaller],
    ['agents/agent-task-scheduler.js', patchScheduler],
    ['agents/agent-task-scheduler.test.js', patchSchedulerTest],
    ['.github/workflows/storyforge-core-tests.yml', patchCoreWorkflow]
  ];
  const staged = [];
  for (const [relative, transform] of targets) stageFile(root, relative, transform, staged);

  const regressionPath = path.join(root, 'tests', 'server-engine-v6-installer.test.js');
  if (!fs.existsSync(regressionPath)) {
    new vm.Script(REGRESSION_TEST, { filename: 'tests/server-engine-v6-installer.test.js' });
    staged.push({ file: regressionPath, relative: 'tests/server-engine-v6-installer.test.js', before: null, after: REGRESSION_TEST });
  }

  const temporaryFiles = [];
  const committed = [];
  try {
    for (const item of staged) {
      fs.mkdirSync(path.dirname(item.file), { recursive: true });
      const temporary = `${item.file}.${MARKER}.tmp`;
      fs.writeFileSync(temporary, item.after, 'utf8');
      temporaryFiles.push({ ...item, temporary });
    }
    for (const item of temporaryFiles) {
      fs.renameSync(item.temporary, item.file);
      committed.push(item);
    }
  } catch (error) {
    for (const item of committed.reverse()) {
      try {
        if (item.before === null) fs.rmSync(item.file, { force: true });
        else fs.writeFileSync(item.file, item.before, 'utf8');
      } catch {}
    }
    for (const item of temporaryFiles) {
      try { fs.rmSync(item.temporary, { force: true }); } catch {}
    }
    throw error;
  }

  return staged.map(item => item.relative);
}

if (require.main === module) {
  try {
    const changed = applyMainRepairV1();
    console.log(changed.length
      ? `[StoryForge] Main repair v1 applied to: ${changed.join(', ')}`
      : '[StoryForge] Main repair v1 is already installed.');
  } catch (error) {
    console.error(`[StoryForge] Main repair v1 stopped safely: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  MARKER,
  patchServerEngineInstaller,
  patchScheduler,
  patchSchedulerTest,
  patchCoreWorkflow,
  applyMainRepairV1
};
