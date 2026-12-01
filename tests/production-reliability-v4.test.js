'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { attachStoryMemory, buildSceneMemoryContext } = require('../core/storyforge-brain-memory');
const { buildContinuityGuard, callStructuredAgent } = require('../agents/master-production-supervisor');
const { normalizePlan } = require('../core/storyforge-continuity-api');
const { inspectProductionPlan } = require('../core/storyforge-brain-self-check');

function makePlan() {
  const scenes = [{
    number: 1,
    title: 'The discovery',
    setting: 'A bright Roblox town square',
    action: 'Aarav finds the glowing map and shows it to Mira.',
    camera: 'Tracking shot',
    emotionalTone: 'Curious',
    characterIds: ['aarav'],
    locationId: 'town',
    propIds: ['map'],
    continuityFromPrevious: 'Opening scene.',
    explicitChanges: [],
    characterChanges: [],
    endingFrameGoal: 'Aarav holds the map in the foreground.'
  }];
  return {
    movieBible: {
      title: 'The Lost Map',
      worldDescription: 'A colorful Roblox town.',
      visualStyle: 'Roblox Cinematic',
      colorPalette: 'Blue, gold and green',
      globalContinuityRules: ['Keep character appearance and clothing stable.'],
      characters: [
        { id: 'aarav', name: 'Aarav', role: 'Explorer', appearance: 'Blocky Roblox adventurer', face: 'Round face', hair: 'Short black hair', clothing: 'Blue jacket', clothingColors: 'Blue and black', accessories: 'Backpack' },
        { id: 'mira', name: 'Mira', role: 'Friend', appearance: 'Blocky Roblox adventurer', face: 'Round face', hair: 'Long brown hair', clothing: 'Yellow hoodie', clothingColors: 'Yellow and white', accessories: 'Wrist band' }
      ],
      locations: [{ id: 'town', name: 'Town', description: 'Bright town square', visualRules: 'Keep the same layout.' }],
      props: [{ id: 'map', name: 'Map', description: 'Gold-edged folded map', visualRules: 'Keep the same design.' }]
    },
    scenes,
    scenePrompts: [{ sceneNumber: 1, title: 'The discovery', prompt: 'PRIMARY_ACTION: Aarav runs forward, finds the map, and raises it into view. ' + 'movement '.repeat(3000) }]
  };
}

test('memory attachment preserves the opening action when a scene prompt exceeds the limit', () => {
  const result = attachStoryMemory(makePlan(), {}, 11500);
  const prompt = result.scenePrompts[0].prompt;
  assert.ok(prompt.length <= 11500);
  assert.ok(prompt.startsWith('PRIMARY_ACTION: Aarav runs forward'));
  assert.match(prompt, /STORYFORGE PERSISTENT MEMORY/);
});

test('scene memory and continuity guard include only explicitly assigned characters', () => {
  const plan = makePlan();
  const memoryPlan = attachStoryMemory(plan);
  const context = buildSceneMemoryContext(memoryPlan.storyMemory, 0);
  const guard = buildContinuityGuard(plan, 0);
  assert.match(context, /Aarav \[aarav\]/);
  assert.doesNotMatch(context, /Mira \[mira\]/);
  assert.match(guard, /Aarav \[aarav\]/);
  assert.doesNotMatch(guard, /Mira \[mira\]/);
});

test('structured agents retry malformed JSON once and report the recovery', async () => {
  let calls = 0;
  const result = await callStructuredAgent({
    role: 'Test agent',
    system: 'Return JSON.',
    user: 'Create a result.',
    maxTokens: 100,
    temperature: 0,
    callChat: async () => (++calls === 1 ? '{broken' : '{"ok":true}'),
    parseJson: JSON.parse,
    normalize: value => {
      if (value.ok !== true) throw new Error('The required ok flag is missing.');
      return value;
    }
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.value, { ok: true });
  assert.equal(result.recovered, true);
  assert.equal(result.attempts, 2);
});

test('structured agents do not retry provider failures', async () => {
  let calls = 0;
  await assert.rejects(callStructuredAgent({
    role: 'Test agent', system: 'Return JSON.', user: 'Create a result.',
    callChat: async () => { calls += 1; const error = new Error('Agnes 429: queue is full'); error.status = 429; throw error; },
    parseJson: JSON.parse
  }), /queue is full/);
  assert.equal(calls, 1);
});

test('normalization rejects unknown character, location, and prop references instead of dropping them', () => {
  const raw = makePlan();
  assert.throws(() => normalizePlan({ ...raw, scenes: [{ ...raw.scenes[0], characterIds: ['ghost'] }] }, 1), /unknown character IDs/);
  assert.throws(() => normalizePlan({ ...raw, scenes: [{ ...raw.scenes[0], locationId: 'unknown_place' }] }, 1), /unknown location ID/);
  assert.throws(() => normalizePlan({ ...raw, scenes: [{ ...raw.scenes[0], propIds: ['unknown_item'] }] }, 1), /unknown prop IDs/);
});

test('self-check flags duplicate location and prop IDs as blocking errors', () => {
  const plan = makePlan();
  plan.movieBible.locations.push({ id: 'town', name: 'Duplicate town' });
  plan.movieBible.props.push({ id: 'map', name: 'Duplicate map' });
  const report = inspectProductionPlan(plan, 1);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some(issue => issue.code === 'duplicate_location_id' && issue.severity === 'high'));
  assert.ok(report.issues.some(issue => issue.code === 'duplicate_prop_id' && issue.severity === 'high'));
});
