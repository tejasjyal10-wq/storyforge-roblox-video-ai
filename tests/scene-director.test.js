'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSceneDirection, chooseShotTypes } = require('../agents/scene-director');

test('Scene Director creates multiple distinct, purposeful shots for a scene', () => {
  const result = buildSceneDirection({
    scene: { title: 'A character discovers a letter', action: 'Alex notices a letter on the desk and picks it up.' },
    index: 0,
    seconds: 8,
    visualStyle: 'Roblox Cinematic'
  });
  assert.equal(result.shotTypes.length, 3);
  assert.equal(new Set(result.shotTypes).size, result.shotTypes.length);
  assert.match(result.direction, /do not (?:repeat|replay)/i);
  assert.ok(result.shotTypes.includes('detail insert') || result.shotTypes.includes('close-up reaction'));
});

test('Scene Director scales shot count to clip duration', () => {
  const scene = { title: 'A journey', action: 'The character walks through the city.' };
  assert.equal(chooseShotTypes(scene, 0, 4).length, 2);
  assert.equal(chooseShotTypes(scene, 1, 8).length, 3);
  assert.equal(chooseShotTypes(scene, 2, 12).length, 4);
});

test('Scene Director varies shot selection between scene positions', () => {
  const scene = { title: 'A conversation', action: 'Two characters talk and react.' };
  const first = chooseShotTypes(scene, 0, 8);
  const second = chooseShotTypes(scene, 1, 8);
  assert.notDeepEqual(first, second);
});
