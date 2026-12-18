'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  chooseBrain,
  createStoryForgeBrainEngine,
  quickSystemPrompt,
  isRetryablePlanningFailure
} = require('../core/storyforge-brain-engine');
const { buildStoryMemory, buildSceneMemoryContext, attachStoryMemory } = require('../core/storyforge-brain-memory');
const { inspectProductionPlan, applySafeMetadataRepairs } = require('../core/storyforge-brain-self-check');

function makePlan(sceneCount = 2) {
  const scenes = Array.from({ length: sceneCount }, (_, index) => ({
    number: index + 1,
    title: index === 0 ? 'The discovery' : `The next beat ${index + 1}`,
    setting: index === 0 ? 'A colorful Roblox town' : 'The town gate',
    action: index === 0 ? 'Aarav runs toward a glowing map and picks it up.' : `Aarav follows the map and opens the gate in beat ${index + 1}.`,
    camera: 'Tracking shot',
    emotionalTone: index === sceneCount - 1 ? 'Triumphant' : 'Curious',
    characterIds: ['aarav'],
    locationId: 'town',
    propIds: ['map'],
    continuityFromPrevious: index === 0 ? 'Opening moment.' : 'Continue from Aarav carrying the same map.',
    explicitChanges: [],
    characterChanges: [],
    endingFrameGoal: index === sceneCount - 1 ? 'The gate opens.' : 'Aarav reaches the gate.'
  }));
  return {
    movieBible: {
      title: 'The Lost Map',
      worldDescription: 'A bright stylized Roblox town with a stone gate.',
      visualStyle: 'Roblox Cinematic',
      colorPalette: 'Blue, gold and green',
      globalContinuityRules: ['Keep Aarav and his outfit unchanged.'],
      characters: [{
        id: 'aarav', name: 'Aarav', role: 'Explorer', appearance: 'A young Roblox adventurer.',
        face: 'Round friendly face', hair: 'Short black hair', clothing: 'Blue jacket and dark trousers',
        clothingColors: 'Blue jacket, dark trousers', accessories: 'Small backpack', continuityRules: ['Same outfit']
      }],
      locations: [{ id: 'town', name: 'Town', description: 'Bright stone town.', visualRules: 'Same gate and street layout.' }],
      props: [{ id: 'map', name: 'Map', description: 'Small folded gold-edged map.', visualRules: 'Keep its shape and color.' }]
    },
    scenes,
    scenePrompts: scenes.map((scene, index) => ({ sceneNumber: index + 1, title: scene.title, prompt: `Aarav actively moves through the town in scene ${index + 1}.` }))
  };
}

function normalizeForTest(raw, sceneCount) {
  if (!raw || !Array.isArray(raw.scenes) || raw.scenes.length !== sceneCount) throw new Error('scene count mismatch');
  return { movieBible: raw.movieBible, scenes: raw.scenes };
}

function makeEngine({ callChat, strongBrain, poloBrain = null, fallbackToStrong = true, strictPolo = false } = {}) {
  return createStoryForgeBrainEngine({
    callChat: callChat || (async () => JSON.stringify(makePlan(2))),
    parseJson: JSON.parse,
    normalizePlan: normalizeForTest,
    strongBrain: strongBrain || (async () => ({ ...makePlan(2), agentReport: { supervisor: { status: 'approved', reviewPasses: 1 } } })),
    poloBrain,
    fallbackToStrong,
    strictPolo
  });
}

test('auto-routing gives Strong Brain greater authority for normal multi-scene stories', () => {
  assert.equal(chooseBrain({ storyIdea: 'Two friends find a map.', sceneCount: 3 }).brain, 'quick');
  assert.equal(chooseBrain({ storyIdea: 'Two friends find a map and overcome obstacles.', sceneCount: 5 }).brain, 'strong');
  assert.equal(chooseBrain({ storyIdea: 'A short story with parallel timelines and a hidden identity.', sceneCount: 2 }).brain, 'strong');
  assert.equal(chooseBrain({ storyIdea: 'Simple prompt.', sceneCount: 2, brainMode: 'strong' }).brain, 'strong');
  assert.equal(chooseBrain({ storyIdea: 'Complex mystery with several twists.', sceneCount: 10, brainMode: 'quick' }).brain, 'quick');
});


test('POLO is the primary planner when configured and prevents Agnes planning calls', async () => {
  let poloCalls = 0;
  let strongCalls = 0;
  let quickCalls = 0;
  const expected = {
    ...makePlan(2),
    agentReport: {
      polo: { provider: 'kira_chunked', planningStrategy: 'one bible plus scene requests' },
      supervisor: { role: 'POLO Review Council', status: 'approved' }
    }
  };
  const engine = makeEngine({
    poloBrain: {
      configured: true,
      run: async input => {
        poloCalls += 1;
        assert.equal(input.sceneCount, 2);
        return expected;
      }
    },
    callChat: async () => { quickCalls += 1; return '{}'; },
    strongBrain: async () => { strongCalls += 1; return makePlan(2); }
  });

  const result = await engine.run({ storyIdea: 'Aarav finds a map.', sceneCount: 2 });

  assert.equal(poloCalls, 1);
  assert.equal(strongCalls, 0);
  assert.equal(quickCalls, 0);
  assert.equal(result.agentReport.brainEngine.selected, 'polo');
  assert.equal(result.agentReport.brainEngine.authority, 'polo-primary');
  assert.equal(result.agentReport.mode, 'polo-primary-chunked');
  assert.equal(result.scenePrompts.length, 2);
});

test('POLO failure falls back to the existing Agnes supervisor and records why', async () => {
  let strongCalls = 0;
  const engine = makeEngine({
    poloBrain: {
      configured: true,
      run: async () => { throw new Error('POLO returned HTTP 503'); }
    },
    strongBrain: async () => {
      strongCalls += 1;
      return { ...makePlan(2), agentReport: { supervisor: { status: 'approved' } } };
    }
  });

  const result = await engine.run({ storyIdea: 'Aarav finds a map.', sceneCount: 2 });

  assert.equal(strongCalls, 1);
  assert.equal(result.agentReport.brainEngine.selected, 'strong');
  assert.equal(result.agentReport.brainEngine.fallbackUsed, true);
  assert.match(result.agentReport.brainEngine.quickError, /POLO returned HTTP 503/);
});

test('strict POLO mode never falls back to Agnes, even when the UI requests Strong Brain', async () => {
  let strongCalls = 0;
  const engine = makeEngine({
    strictPolo: true,
    poloBrain: {
      configured: true,
      run: async () => { throw new Error('POLO planning request failed: HTTP 401'); }
    },
    strongBrain: async () => { strongCalls += 1; return makePlan(2); }
  });

  await assert.rejects(
    engine.run({ storyIdea: 'Aarav finds a map.', sceneCount: 2, brainMode: 'strong' }),
    /POLO primary planning failed; Agnes fallback is disabled: POLO planning request failed: HTTP 401/
  );
  assert.equal(strongCalls, 0);
});

test('Quick Brain prompt preserves one-pass execution and stronger director/continuity rules', () => {
  const prompt = quickSystemPrompt();
  assert.match(prompt, /ONE model call/);
  assert.match(prompt, /cause-and-effect/);
  assert.match(prompt, /exact colors/);
  assert.match(prompt, /Roblox-compatible/);
});

test('Quick Brain uses exactly one AI call and adds job-scoped memory to every scene', async () => {
  let calls = 0;
  const raw = makePlan(2);
  const engine = makeEngine({ callChat: async () => { calls += 1; return JSON.stringify(raw); } });
  const result = await engine.run({ storyIdea: 'Aarav finds a map.', sceneCount: 2, brainMode: 'quick', seconds: 8 });
  assert.equal(calls, 1);
  assert.equal(result.scenePrompts.length, 2);
  assert.equal(result.agentReport.brainEngine.version, 3);
  assert.equal(result.agentReport.brainEngine.selected, 'quick');
  assert.equal(result.agentReport.brainEngine.memory.status, 'attached');
  assert.match(result.scenePrompts[0].prompt, /STORYFORGE PERSISTENT MEMORY/);
  assert.match(result.scenePrompts[1].prompt, /Recent story history/);
  assert.equal(result.agentReport.supervisor.status, 'approved');
});

test('Quick Brain retries a malformed JSON response before escalating', async () => {
  let calls = 0;
  const raw = makePlan(2);
  const engine = makeEngine({
    callChat: async () => {
      calls += 1;
      return calls === 1 ? '{malformed response' : JSON.stringify(raw);
    }
  });
  const result = await engine.run({
    storyIdea: 'Aarav finds a map.',
    sceneCount: 2,
    brainMode: 'quick'
  });
  assert.equal(calls, 2);
  assert.equal(result.agentReport.brainEngine.selected, 'quick');
  assert.equal(result.scenePrompts.length, 2);
});

test('Strong Brain directs planning and Quick Brain performs only local execution', async () => {
  let strongCalls = 0;
  let quickCalls = 0;
  const expected = { ...makePlan(5), agentReport: { supervisor: { role: 'Master Production Supervisor', status: 'approved', reviewPasses: 1 } } };
  const engine = makeEngine({
    callChat: async () => { quickCalls += 1; return '{}'; },
    strongBrain: async input => { strongCalls += 1; assert.equal(input.sceneCount, 5); return expected; }
  });
  const result = await engine.run({ storyIdea: 'Aarav and Mira explore a mysterious city.', sceneCount: 5, brainMode: 'strong' });
  assert.equal(strongCalls, 1);
  assert.equal(quickCalls, 0);
  assert.equal(result.agentReport.brainEngine.selected, 'strong');
  assert.equal(result.agentReport.quickExecution.modelCalls, 0);
  assert.equal(result.agentReport.supervisor.status, 'approved');
  assert.equal(result.scenePrompts.length, 5);
});

test('Quick Brain structural failure escalates to Strong Brain once and records recovery', async () => {
  let strongCalls = 0;
  const expected = { ...makePlan(2), agentReport: { supervisor: { status: 'approved' } } };
  const engine = makeEngine({
    callChat: async () => '{broken json',
    strongBrain: async () => { strongCalls += 1; return expected; }
  });
  const result = await engine.run({ storyIdea: 'A simple map story.', sceneCount: 2, brainMode: 'quick' });
  assert.equal(strongCalls, 1);
  assert.equal(result.agentReport.brainEngine.selected, 'strong');
  assert.equal(result.agentReport.brainEngine.fallbackUsed, true);
  assert.equal(result.agentReport.brainEngine.recovery.status, 'not-needed');
  assert.equal(result.agentReport.mode, 'dual-brain-v3-strong-recovery');
});

test('provider errors do not trigger duplicate fallback calls', async () => {
  let strongCalls = 0;
  const providerError = new Error('Agnes 429: queue is full');
  providerError.status = 429;
  const engine = makeEngine({ callChat: async () => { throw providerError; }, strongBrain: async () => { strongCalls += 1; return makePlan(2); } });
  await assert.rejects(engine.run({ storyIdea: 'Aarav finds a map.', sceneCount: 2, brainMode: 'quick' }), /queue is full/);
  assert.equal(strongCalls, 0);
  assert.equal(isRetryablePlanningFailure(providerError), false);
});

test('story memory tracks scene order and explicit clothing changes without cross-job state', () => {
  const plan = makePlan(2);
  plan.scenes[0].characterChanges = [{ characterId: 'aarav', resultingClothing: 'Green raincoat', resultingClothingColors: 'Green and black', reason: 'He puts on a raincoat.' }];
  const memory = buildStoryMemory(plan, { projectId: 'project-123' });
  assert.equal(memory.scope, 'single-planning-job');
  assert.equal(memory.projectId, 'project-123');
  assert.match(buildSceneMemoryContext(memory, 1), /outfit=Green raincoat/);
  assert.match(buildSceneMemoryContext(memory, 1), /Scene 1 \(The discovery\)/);
  const other = buildStoryMemory(makePlan(2));
  assert.match(buildSceneMemoryContext(other, 1), /outfit=Blue jacket and dark trousers/);
});

test('memory attachment respects the provider prompt size budget', () => {
  const plan = makePlan(2);
  plan.scenePrompts[0].prompt = 'x'.repeat(18000);
  const result = attachStoryMemory(plan, {}, 11500);
  assert.ok(result.scenePrompts[0].prompt.length <= 11500);
  assert.match(result.scenePrompts[0].prompt, /STORYFORGE PERSISTENT MEMORY/);
});

test('self-check flags missing scene actions and only repairs safe numbering metadata', () => {
  const broken = makePlan(2);
  broken.scenes[0].number = 9;
  broken.scenePrompts[1].sceneNumber = 8;
  broken.scenes[1].action = '';
  const repaired = applySafeMetadataRepairs(broken);
  assert.equal(repaired.result.scenes[0].number, 1);
  assert.equal(repaired.result.scenePrompts[1].sceneNumber, 2);
  assert.equal(repaired.repairs.length, 2);
  const inspection = inspectProductionPlan(repaired.result, 2);
  assert.equal(inspection.ok, false);
  assert.ok(inspection.issues.some(item => item.code === 'missing_scene_action'));
});

test('exact repeated adjacent scene actions are warnings, not invented corrections', () => {
  const plan = makePlan(2);
  plan.scenes[1].action = plan.scenes[0].action;
  const inspection = inspectProductionPlan(plan, 2);
  assert.equal(inspection.ok, true);
  assert.ok(inspection.issues.some(item => item.code === 'repeated_adjacent_action' && item.severity === 'low'));
});

test('Strong Brain self-check failures are reported rather than silently downgraded to Quick Brain', async () => {
  let quickCalls = 0;
  const incomplete = { ...makePlan(2), scenes: makePlan(2).scenes.slice(0, 1), agentReport: { supervisor: { status: 'approved' } } };
  const engine = makeEngine({
    callChat: async () => { quickCalls += 1; return JSON.stringify(makePlan(2)); },
    strongBrain: async () => incomplete
  });
  await assert.rejects(
    engine.run({ storyIdea: 'A complicated adventure.', sceneCount: 2, brainMode: 'strong' }),
    /self-check rejected the plan/
  );
  assert.equal(quickCalls, 0);
});
