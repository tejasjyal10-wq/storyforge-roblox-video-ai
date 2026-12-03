'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFallbackPlan } = require('./polo-adapter');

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
