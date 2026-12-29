'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  normalizeSceneCount, parseModelJson, normalizePlan, buildCharacterReferencePrompt, createContinuityRouter
} = require('../core/storyforge-continuity-api');
const { applyContinuityPatches, patchHtml } = require('../apply-continuity-updates');
const { mapWithConcurrency, buildFinalScenePrompt, normalizeReview } = require('../agents/master-production-supervisor');

const examplePlan = {
  movieBible: {
    title: 'The Red Shirt', worldDescription: 'A quiet coastal village and an old lighthouse.',
    visualStyle: 'Cinematic 3D', colorPalette: 'Warm gold and deep blue',
    characters: [{
      id: 'hero', name: 'Ari', role: 'Main character', appearance: 'A teenage hero with a round face and slim build.',
      face: 'Same round face and dark eyes', hair: 'Short black hair', clothing: 'Red shirt and navy trousers',
      clothingColors: 'Bright red shirt, navy trousers', accessories: 'Small canvas backpack'
    }],
    locations: [{ id: 'village', name: 'Coastal village', description: 'A quiet village beside the sea.', visualRules: 'Keep the lighthouse on the eastern cliff.' }],
    props: [{ id: 'lantern', name: 'Old lantern', description: 'A brass lantern with blue glass.', visualRules: 'Keep its brass frame and blue glass unchanged.' }]
  },
  scenes: [
    { number: 1, title: 'Village', setting: 'Village square', action: 'Ari looks at the lighthouse.', camera: 'Wide shot', characterIds: ['hero'], locationId: 'village', propIds: ['lantern'] },
    { number: 2, title: 'Lighthouse', setting: 'Lighthouse path', action: 'Ari walks toward the lighthouse.', camera: 'Tracking shot', characterIds: ['hero'], locationId: 'village' }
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
  assert.equal(plan.movieBible.locations[0].id, 'village');
  assert.equal(plan.scenes[0].locationId, 'village');
  assert.deepEqual(plan.scenes[0].propIds, ['lantern']);
});

test('planner rejects a scene count mismatch rather than silently dropping scenes', () => {
  assert.throws(() => normalizePlan(examplePlan, 3), /requested/);
});

test('JSON parser handles model markdown fences', () => {
  assert.deepEqual(parseModelJson('```json\n{"ok":true}\n```'), { ok: true });
});

test('JSON parser extracts JSON from array-based provider content blocks', () => {
  assert.deepEqual(parseModelJson([{ type: 'text', text: '```json\n{"ok":true}\n```' }]), { ok: true });
  assert.deepEqual(parseModelJson({ content: [{ type: 'text', text: '{"ok":true}' }] }), { ok: true });
  assert.deepEqual(parseModelJson({ choices: [{ message: { content: [{ type: 'text', text: '{"ok":true}' }] } }] }), { ok: true });
});

test('character reference prompt preserves the specified outfit and colors', () => {
  const prompt = buildCharacterReferencePrompt(examplePlan.movieBible);
  assert.match(prompt, /Red shirt and navy trousers/);
  assert.match(prompt, /Bright red shirt, navy trousers/);
  assert.match(prompt, /No text, labels/);
});


test('supervised planner runs the architect, parallel scene agents, and master review', async () => {
  const routes = new Map();
  const fakeExpress = { Router: () => ({ post: (name, handler) => routes.set(name, handler) }) };
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    const system = body.messages?.[0]?.content || '';
    calls.push(system);
    let content;
    if (system.includes('You are the Story Architect')) {
      content = JSON.stringify(examplePlan);
    } else if (system.includes('You are Scene Production Agent')) {
      const match = system.match(/Agent (\d+)/);
      const n = match ? Number(match[1]) : 1;
      content = JSON.stringify({ scenePrompt: `Scene ${n}: cinematic moving shot of Ari following the planned action. Maintain the approved coastal village world.` });
    } else if (system.includes('You are the StoryForge Master Production Supervisor')) {
      content = JSON.stringify({ approved: true, summary: 'All scene prompts preserve the shared character and world references.', issues: [], corrections: [] });
    } else {
      throw new Error(`Unexpected AI role: ${system.slice(0, 80)}`);
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
  };
  try {
    createContinuityRouter({ express: fakeExpress, baseUrl: 'https://provider.example', apiKey: 'test-key', plannerModel: 'agnes-2.5-flash' });
    const res = { status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
    await routes.get('/plan')({ body: { storyIdea: 'Ari visits a lighthouse.', sceneCount: 2, visualStyle: 'Cinematic 3D', duration: 12 } }, res);
    assert.equal(res.statusCode, undefined);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.scenes.length, 2);
    assert.equal(res.body.scenePrompts.length, 2);
    assert.equal(res.body.plannerModel, 'agnes-2.5-flash');
    assert.equal(res.body.agentReport.storyArchitect.status, 'completed');
    assert.equal(res.body.agentReport.sceneAgents.length, 2);
    assert.equal(res.body.agentReport.supervisor.status, 'approved');
    assert.match(res.body.scenePrompts[0].prompt, /STORYFORGE MASTER CONTINUITY CONTRACT/);
    assert.match(res.body.scenePrompts[0].prompt, /Red shirt and navy trousers/);
    assert.equal(calls.length, 4, 'one architect, two scene agents, and one supervisor request should run');
  } finally {
    global.fetch = originalFetch;
  }
});

test('final scene prompt preserves mandatory continuity rules within provider size limit', () => {
  const finalPrompt = buildFinalScenePrompt('x'.repeat(6000), 'REQUIRED SCENE ACTION', 'LOCKED CHARACTER: blue jacket\nDO NOT CHANGE CHARACTER IDENTITY', 5000);
  assert.ok(finalPrompt.length <= 5000);
  assert.match(finalPrompt, /REQUIRED SCENE ACTION/);
  assert.match(finalPrompt, /DO NOT CHANGE CHARACTER IDENTITY/);
});

test('master review cannot approve an unresolved high-severity issue', () => {
  const blocked = normalizeReview({ approved: true, issues: [{ sceneNumber: 2, severity: 'high', description: 'Character outfit changes.' }], corrections: [] }, 3);
  assert.equal(blocked.approved, false);
  const corrected = normalizeReview({ approved: true, issues: [{ sceneNumber: 2, severity: 'high', description: 'Character outfit changes.' }], corrections: [{ sceneNumber: 2, correctedPrompt: 'Keep the same blue jacket.' }] }, 3);
  assert.equal(corrected.approved, true);
});

test('scene-agent concurrency is bounded and result order matches the requested scene order', async () => {
  let active = 0;
  let maximum = 0;
  const result = await mapWithConcurrency([0, 1, 2, 3, 4], 2, async value => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active -= 1;
    return value * 2;
  });
  assert.equal(maximum, 2);
  assert.deepEqual(result, [0, 2, 4, 6, 8]);
});

test('reference API route returns only a valid HTTP(S) image URL', async () => {
  const routes = new Map();
  const fakeExpress = { Router: () => ({ post: (name, handler) => routes.set(name, handler) }) };
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    const request = JSON.parse(options.body);
    if (String(url).endsWith('/v1/chat/completions')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: request.messages[1].content } }] }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ url: 'https://images.example.test/cast-sheet.png' }] }) };
  };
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
    assert.match(patchedStudio, /Master Supervisor.*parallel video workers/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('startup patcher upgrades the earlier sequential Studio message without duplicating scripts', () => {
  const prior = '<body><p>Each scene uses a separate 4, 8, or 12-second clip. StoryForge plans scenes first and generates them sequentially with shared character continuity.</p><script src=\"/storyforge-continuity.js\"></script></body>';
  const upgraded = patchHtml(prior, 'storyforge-continuity.js');
  assert.match(upgraded, /Master Supervisor/);
  assert.match(upgraded, /parallel video workers/);
  assert.doesNotMatch(upgraded, /generated sequentially/);
  assert.equal((upgraded.match(/storyforge-continuity\.js/g) || []).length, 1);
});
