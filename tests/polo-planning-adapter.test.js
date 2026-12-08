'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPoloPlanningAdapter, projectKey } = require('../core/polo-planning-adapter');
const { normalizePlan } = require('../core/storyforge-continuity-api');

function makePoloResponse(overrides = {}) {
  return {
    ok: true,
    plan: {
      title: 'The Floating Garden',
      visual_style: 'Roblox-inspired 3D animation',
      aspect_ratio: '9:16',
      characters: [{
        id: 'aarav', name: 'Aarav',
        appearance: 'A young explorer with dark hair and expressive eyes.',
        outfit: 'Blue jacket, dark trousers and white shoes.',
        voice: 'Clear youthful voice.',
        personality: 'Curious and determined.'
      }],
      world_bible: {
        setting: 'A floating garden above a cloud city.',
        visual_palette: 'Sky blue, green and warm gold.',
        lighting: 'Soft morning sunlight.',
        atmosphere: 'Hopeful and adventurous.',
        recurring_elements: ['floating stone paths']
      },
      continuity_rules: ['Keep Aarav appearance and outfit unchanged.'],
      scenes: [
        {
          scene_number: 1, duration_seconds: 8, location: 'Cloud Garden',
          action: 'Aarav steps onto a floating path and discovers the garden.',
          camera_movement: 'Smooth forward tracking shot.',
          visual_prompt: 'Roblox 3D animation showing Aarav stepping onto a floating stone path.',
          character_ids: ['aarav'], transition: 'Aarav notices the fountain.',
          continuity_notes: 'Keep the same outfit and garden design.',
          environment_details: 'Floating stone paths, clouds and a glowing fountain.',
          key_props: ['golden compass'], lighting: 'Soft morning sunlight.'
        },
        {
          scene_number: 2, duration_seconds: 8, location: 'Power Fountain',
          action: 'Aarav places the golden compass beside the fountain and restarts its light.',
          camera_movement: 'Slow push-in toward the fountain.',
          visual_prompt: 'Roblox 3D animation showing Aarav restarting the glowing fountain.',
          character_ids: ['aarav'], transition: 'The garden lights return.',
          continuity_notes: 'Continue with the same character and carry the compass forward.',
          environment_details: 'A stone fountain with glowing blue channels and cloud platforms.',
          key_props: ['golden compass'], lighting: 'Consistent warm morning light.'
        }
      ]
    },
    polo: {
      version: '1.1.0',
      planner_mode: 'deep_brain',
      planner_provider: 'kira_chunked',
      repair_attempts: 0,
      fallback_used: false,
      reviewers: [],
      warnings: []
    },
    ...overrides
  };
}

test('POLO adapter calls the protected plan endpoint and compiles StoryForge scene prompts', async () => {
  let calledUrl = '';
  let calledInit;
  const adapter = createPoloPlanningAdapter({
    baseUrl: 'https://polo.example',
    apiToken: 'test-token',
    normalizePlan,
    fetchImpl: async (url, init) => {
      calledUrl = url;
      calledInit = init;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(makePoloResponse())
      };
    }
  });

  const result = await adapter.run({
    storyIdea: 'Aarav discovers a floating garden and restores its power.',
    sceneCount: 2,
    seconds: 8,
    visualStyle: 'Roblox-inspired 3D animation',
    continuityLock: true,
    audio: { backgroundMusic: true }
  });

  assert.equal(calledUrl, 'https://polo.example/api/v1/plan');
  assert.equal(calledInit.headers.Authorization, 'Bearer test-token');
  const request = JSON.parse(calledInit.body);
  assert.equal(request.scene_count, 2);
  assert.equal(request.seconds_per_scene, 8);
  assert.equal(request.aspect_ratio, '9:16');
  assert.equal(result.movieBible.title, 'The Floating Garden');
  assert.equal(result.scenes.length, 2);
  assert.equal(result.scenePrompts.length, 2);
  assert.match(result.scenePrompts[0].prompt, /STORYFORGE MASTER CONTINUITY CONTRACT/);
  assert.equal(result.agentReport.polo.provider, 'kira_chunked');
});

test('POLO adapter refuses deterministic Quick Brain fallback by default', async () => {
  const adapter = createPoloPlanningAdapter({
    baseUrl: 'https://polo.example',
    apiToken: 'test-token',
    normalizePlan,
    fetchImpl: async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify(makePoloResponse({
        polo: { planner_mode: 'quick_brain_fallback', planner_provider: 'quick_fallback', fallback_used: true }
      }))
    })
  });
  await assert.rejects(
    adapter.run({ storyIdea: 'Aarav discovers a floating garden.', sceneCount: 2 }),
    /deterministic Quick Brain fallback/
  );
});

test('POLO adapter requires a server-side Bearer token before making requests', async () => {
  let calls = 0;
  const adapter = createPoloPlanningAdapter({
    baseUrl: 'https://polo.example',
    apiToken: '',
    normalizePlan,
    fetchImpl: async () => { calls += 1; throw new Error('must not run'); }
  });
  await assert.rejects(
    adapter.run({ storyIdea: 'Aarav discovers a floating garden.', sceneCount: 2 }),
    /POLO planning is not configured/
  );
  assert.equal(calls, 0);
});

test('POLO project key remains stable for the same series identifier', () => {
  assert.equal(projectKey({ seriesId: 'the-second-life', storyIdea: 'Episode 1' }),
    projectKey({ seriesId: 'the-second-life', storyIdea: 'Episode 2' }));
  assert.notEqual(projectKey({ seriesId: 'series-a' }), projectKey({ seriesId: 'series-b' }));
});
