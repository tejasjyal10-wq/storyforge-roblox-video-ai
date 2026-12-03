'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildFallbackPlan,
  buildPoloPrompt,
  normalizePlan,
  requestPolo
} = require('./polo-adapter');

test('POLO fallback creates the StoryForge scene-plan contract', () => {
  const plan = buildFallbackPlan({
    story: 'A hero enters a mysterious forest.',
    genres: ['Adventure'],
    visualStyle: 'Roblox Cinematic',
    characterMode: 'automatic',
    duration: 8,
    audio: { soundEffects: true }
  });

  assert.equal(plan.schema, 'storyforge.polo.scene-plan.v1');
  assert.equal(plan.source, 'storyforge-local-fallback');
  assert.equal(plan.aiConnected, false);
  assert.equal(plan.story.idea, 'A hero enters a mysterious forest.');
  assert.ok(Array.isArray(plan.scenes));
  assert.ok(plan.scenes.length > 0);
  assert.equal(plan.scenes[0].order, 1);
});

test('POLO prompt carries StoryForge story and visual context', () => {
  const prompt = buildPoloPrompt({
    story: 'A hero enters a mysterious forest.',
    genres: ['Adventure'],
    visualStyle: 'Roblox Cinematic'
  });

  assert.match(prompt, /A hero enters a mysterious forest/);
  assert.match(prompt, /Genres: Adventure/);
  assert.match(prompt, /Roblox Cinematic/);
  assert.match(prompt, /character identity/);
});

test('POLO v1.0.0 response is normalized into StoryForge scenes', () => {
  const result = normalizePlan({
    ok: true,
    plan: {
      title: 'Forest Adventure',
      scenes: [{
        scene_number: 1,
        duration_seconds: 8,
        location: 'Forest',
        action: 'The hero walks through the forest.',
        camera_movement: 'Slow tracking shot',
        visual_prompt: 'Cinematic Roblox forest adventure.',
        character_ids: ['hero'],
        continuity_notes: 'Keep the hero design consistent.'
      }]
    },
    polo: {
      version: '1.0.0',
      planner_mode: 'quick_brain_fallback',
      fallback_used: true
    }
  }, {
    story: 'A hero enters a mysterious forest.',
    genres: ['Adventure'],
    visualStyle: 'Roblox Cinematic',
    characterMode: 'automatic',
    duration: 8
  });

  assert.equal(result.source, 'polo-v1.0.0');
  assert.equal(result.aiConnected, true);
  assert.equal(result.polo.version, '1.0.0');
  assert.equal(result.scenes.length, 1);
  assert.equal(result.scenes[0].id, 'scene-1');
  assert.equal(result.scenes[0].camera, 'Slow tracking shot');
  assert.match(result.scenes[0].productionPrompt, /Cinematic Roblox forest adventure/);
});

test('requestPolo uses the real POLO v1.0.0 /api/v1/plan contract', async () => {
  const originalUrl = process.env.POLO_URL;
  const originalFetch = global.fetch;
  process.env.POLO_URL = 'http://polo.test';
  delete process.env.POLO_API_KEY;

  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({
      ok: true,
      plan: {
        title: 'Test',
        scenes: [{
          scene_number: 1,
          duration_seconds: 8,
          location: 'Forest',
          action: 'The hero enters.',
          visual_prompt: 'Roblox cinematic forest.'
        }]
      },
      polo: { version: '1.0.0' }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  // Reload so the module reads POLO_URL for this isolated test.
  delete require.cache[require.resolve('./polo-adapter')];
  const adapter = require('./polo-adapter');

  const result = await adapter.requestPolo({
    story: 'A hero enters a mysterious forest.',
    genres: ['Adventure'],
    visualStyle: 'Roblox Cinematic',
    duration: 8
  });

  const body = JSON.parse(request.options.body);
  assert.equal(request.url, 'http://polo.test/api/v1/plan');
  assert.equal(body.project_id, 'storyforge');
  assert.equal(body.scene_count, 5);
  assert.equal(body.seconds_per_scene, 8);
  assert.equal(body.visual_style, 'Roblox Cinematic');
  assert.equal(body.aspect_ratio, '16:9');
  assert.equal(result.source, 'polo-v1.0.0');
  assert.equal(result.scenes.length, 1);

  global.fetch = originalFetch;
  delete require.cache[require.resolve('./polo-adapter')];
  if (originalUrl === undefined) delete process.env.POLO_URL;
  else process.env.POLO_URL = originalUrl;
});
