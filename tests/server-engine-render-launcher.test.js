'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { patchPackageJson } = require('../apply-storyforge-server-engine-v6');

test('Server Engine v6 keeps Render launcher as scripts.start', () => {
  const input = JSON.stringify({
    scripts: {
      start: 'node storyforge-render-start.js',
      test: 'node --test'
    }
  });

  const result = JSON.parse(patchPackageJson(input));
  assert.equal(result.scripts.start, 'node storyforge-render-start.js');
  assert.equal(result.scripts.test, 'node apply-storyforge-server-engine-v6.js && node --test');
});
