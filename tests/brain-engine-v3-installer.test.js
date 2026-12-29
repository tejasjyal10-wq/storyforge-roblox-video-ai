'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MARKER, patchApi, patchPackageJson } = require('../apply-storyforge-brain-engine-v3');

const apiFixture = `
'use strict';
const { MasterProductionSupervisor } = require('../agents/master-production-supervisor');
const STORYFORGE_PLANNING_RESILIENCE_V1 = true;
function createContinuityRouter() {
  const callChat = async () => '';
  const productionSupervisor = new MasterProductionSupervisor({
    callChat,
    parseJson: parseModelJson,
    normalizePlan,
    model: plannerModel,
    sceneConcurrency: 3
  });
  const planningJobs = createStoryPlanningJobManager({ database, run: input => productionSupervisor.run(input), plannerModel });
  router.post('/plan-jobs', async (req, res) => {
    const audio = req.body?.audio && typeof req.body.audio === 'object' && !Array.isArray(req.body.audio) ? req.body.audio : {};
    const job = await planningJobs.create({
      request: { storyIdea, sceneCount, genres, visualStyle, characterMode, seconds, continuityLock, audio },
      requestKey: 'key', plannerModel
    });
  });
  router.post('/plan', async (req, res) => {
    const audio = req.body?.audio && typeof req.body.audio === 'object' ? req.body.audio : {};
    const production = await productionSupervisor.run({
      storyIdea,
      sceneCount,
      genres,
      visualStyle,
      characterMode,
      seconds: duration,
        continuityLock,
        audio
      });
  });
}
`;

test('installer connects Strong Brain to both saved and direct planning routes', () => {
  const patched = patchApi(apiFixture);
  assert.match(patched, new RegExp(MARKER));
  assert.match(patched, /createStoryForgeBrainEngine/);
  assert.match(patched, /createPoloPlanningAdapter/);
  assert.match(patched, /poloBrain/);
  assert.match(patched, /projectId/);
  assert.match(patched, /run: input => brainEngine\.run\(input\)/);
  assert.match(patched, /const production = await brainEngine\.run\(/);
  assert.match(patched, /continuityLock, audio, brainMode/);
  assert.match(patched, /audio,\n        brainMode/);
  assert.doesNotThrow(() => new (require('node:vm').Script)(patched));
});

test('installer is idempotent and does not layer multiple brain routers', () => {
  const once = patchApi(apiFixture);
  const twice = patchApi(once);
  assert.equal(twice, once);
  assert.equal((twice.match(/createStoryForgeBrainEngine/g) || []).length, 2);
});

test('installer fails closed if current planning resilience is absent', () => {
  assert.throws(() => patchApi("const { MasterProductionSupervisor } = require('../agents/master-production-supervisor');"), /persisted story-planning repair/);
});

test('package scripts preserve the Render startup launcher', () => {
  const pkg = JSON.stringify({ scripts: { start: 'node storyforge-render-start.js', test: 'node --test' } });
  const patched = JSON.parse(patchPackageJson(pkg));
  assert.equal(patched.scripts.start, 'node storyforge-render-start.js');
  assert.equal(patched.scripts.test, 'node apply-storyforge-brain-engine-v3.js && node --test');
});

test('package scripts install v3 before starting or running tests', () => {
  const pkg = JSON.stringify({ scripts: { start: 'node server.js', test: 'node --test' }, dependencies: { express: '^4.21.2' } });
  const patched = JSON.parse(patchPackageJson(pkg));
  assert.equal(patched.scripts.start, 'node apply-storyforge-brain-engine-v3.js && node server.js');
  assert.equal(patched.scripts.test, 'node apply-storyforge-brain-engine-v3.js && node --test');
  assert.equal(patched.dependencies.express, '^4.21.2');
});
