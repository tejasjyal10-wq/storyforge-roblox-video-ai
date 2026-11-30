'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  normalizeSceneCount, parseModelJson, normalizePlan, buildCharacterReferencePrompt, createContinuityRouter
} = require('../core/storyforge-continuity-api');
const { applyContinuityPatches } = require('../apply-continuity-updates');

const examplePlan = {
  movieBible: {
    title: 'The Red Shirt', worldDescription: 'A quiet coastal village and an old lighthouse.',
    visualStyle: 'Cinematic 3D', colorPalette: 'Warm gold and deep blue',
    characters: [{
      id: 'hero', name: 'Ari', role: 'Main character', appearance: 'A teenage hero with a round face and slim build.',
      face: 'Same round face and dark eyes', hair: 'Short black hair', clothing: 'Red shirt and navy trousers',
      clothingColors: 'Bright red shirt, navy trousers', accessories: 'Small canvas backpack'
    }]
  },
  scenes: [
    { number: 1, title: 'Village', setting: 'Village square', action: 'Ari looks at the lighthouse.', camera: 'Wide shot', characterIds: ['hero'] },
    { number: 2, title: 'Lighthouse', setting: 'Lighthouse path', action: 'Ari walks toward the lighthouse.', camera: 'Tracking shot', characterIds: ['hero'] }
  ]
};

test('scene count accepts 1–10 and rejects invalid values', () => {
  assert.equal(normalizeSceneCount('5'), 5);
  assert.equal(normalizeSceneCount(10), 10);
  for (const value of [0, 11, 1.5, 'custom', null]) assert.throws(() => normalizeSceneCount(value));
});

test('planner output is normalized with stable character IDs and exact scene count', () => {
  const plan = normalizePlan(examplePlan, 2, 'Cinematic 3D');
  assert.equal(plan.scenes.length, 2);
  assert.equal(plan.movieBible.characters[0].id, 'hero');
  assert.equal(plan.scenes[1].characterIds[0], 'hero');
  assert.deepEqual(plan.scenes[0].characterChanges, []);
});

test('planner rejects a scene count mismatch rather than silently dropping scenes', () => {
  assert.throws(() => normalizePlan(examplePlan, 3), /requested/);
});

test('JSON parser handles model markdown fences', () => {
  assert.deepEqual(parseModelJson('```json\n{"ok":true}\n```'), { ok: true });
});

test('character reference prompt preserves the specified outfit and colors', () => {
  const prompt = buildCharacterReferencePrompt(examplePlan.movieBible);
  assert.match(prompt, /Red shirt and navy trousers/);
  assert.match(prompt, /Bright red shirt, navy trousers/);
  assert.match(prompt, /No text, labels/);
});


test('planner API route returns an exact scene plan using the configured chat model', async () => {
  const routes = new Map();
  const fakeExpress = { Router: () => ({ post: (name, handler) => routes.set(name, handler) }) };
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(examplePlan) } }] })
  });
  try {
    createContinuityRouter({ express: fakeExpress, baseUrl: 'https://provider.example', apiKey: 'test-key', plannerModel: 'agnes-2.5-flash' });
    const res = { status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
    await routes.get('/plan')({ body: { storyIdea: 'Ari visits a lighthouse.', sceneCount: 2, visualStyle: 'Cinematic 3D' } }, res);
    assert.equal(res.statusCode, undefined);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.scenes.length, 2);
    assert.equal(res.body.plannerModel, 'agnes-2.5-flash');
  } finally {
    global.fetch = originalFetch;
  }
});

test('reference API route returns only a valid HTTP(S) image URL', async () => {
  const routes = new Map();
  const fakeExpress = { Router: () => ({ post: (name, handler) => routes.set(name, handler) }) };
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: [{ url: 'https://images.example.test/cast-sheet.png' }] }) });
  try {
    createContinuityRouter({ express: fakeExpress, baseUrl: 'https://provider.example', apiKey: 'test-key' });
    const res = { status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
    await routes.get('/reference')({ body: { movieBible: examplePlan.movieBible } }, res);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.imageUrl, 'https://images.example.test/cast-sheet.png');
  } finally {
    global.fetch = originalFetch;
  }
});

test('continuity installer patches required files and is idempotent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storyforge-continuity-'));
  try {
    fs.mkdirSync(path.join(root, 'core'), { recursive: true });
    fs.mkdirSync(path.join(root, 'public'), { recursive: true });
    fs.writeFileSync(path.join(root, 'server.js'), [
      "const { splitStoryIntoScenes } = require('./storyforge-local-planner');",
      'const GENERATION_LIMIT = 3;',
      'versionId: job.versionId || null,',
      "body: JSON.stringify({ model: MODEL, prompt: job.prompt, mode: 'text', seconds: String(job.seconds), size: '720P', aspect_ratio: job.aspectRatio })",
      "async function createJob({ prompt, seconds = 8, aspectRatio = '16:9', videoKey = null, version = null }) {",
      "jobId: id('sf'), model: MODEL, prompt, seconds, aspectRatio,",
      "const providerReady = () => Boolean(KEY && KEY.trim());",
      "const aspectRatio = ['16:9', '9:16', '1:1'].includes(req.body?.aspect_ratio) ? req.body.aspect_ratio : '16:9';",
      'const job = await createJob({ prompt, seconds, aspectRatio });'
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'core/postgres-job-lifecycle.js'), 'versionId: settings.versionId || undefined,');
    fs.writeFileSync(path.join(root, 'public/studio.html'), '<body><p class="genre-help">The connected Agnes video endpoint currently supports one clip of 4, 8, or 12 seconds. Longer multi-clip story assembly is not connected yet.</p></body>');
    fs.writeFileSync(path.join(root, 'public/production.html'), '<body>Production</body>');
    const first = applyContinuityPatches(root);
    assert.equal(first.length, 4);
    const second = applyContinuityPatches(root);
    assert.deepEqual(second, []);
    const patchedServer = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
    assert.match(patchedServer, /mode: Array\.isArray\(job\.referenceImages\)/);
    assert.match(patchedServer, /const GENERATION_LIMIT = 12/);
    assert.match(patchedServer, /createContinuityRouter/);
    const patchedLifecycle = fs.readFileSync(path.join(root, 'core/postgres-job-lifecycle.js'), 'utf8');
    assert.match(patchedLifecycle, /referenceImages: Array\.isArray\(settings\.referenceImages\)/);
    const patchedStudio = fs.readFileSync(path.join(root, 'public/studio.html'), 'utf8');
    assert.match(patchedStudio, /storyforge-continuity\.js/);
    assert.doesNotMatch(patchedStudio, /Longer multi-clip story assembly is not connected yet/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
