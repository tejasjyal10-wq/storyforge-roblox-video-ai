'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { patchPackageJson } = require('../apply-storyforge-audit-repair-v2');

test('audit repair does not recreate npm prestart lifecycle', () => {
  const input = JSON.stringify({
    scripts: {
      start: 'node apply-storyforge-server-engine-v6.js && node server.js',
      pretest: 'node apply-storyforge-volume-repair-v1.js',
      test: 'node apply-storyforge-server-engine-v6.js && node --test'
    },
    dependencies: {}
  });
  const output = JSON.parse(patchPackageJson(input));
  assert.equal(output.scripts.prestart, undefined);
  assert.match(output.scripts.pretest, /apply-storyforge-audit-repair-v2\.js/);
  assert.match(output.scripts.start, /apply-storyforge-unlimited-mp4-v1\.js/);
});
