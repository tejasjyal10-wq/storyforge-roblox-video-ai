'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { patchServer: patchMp4Server, MARKER: MP4_MARKER } = require('../apply-storyforge-unlimited-mp4-v1');
const {
  patchServer: patchServerEngineV6,
  MARKER: SERVER_ENGINE_V6_MARKER
} = require('../apply-storyforge-server-engine-v6');

test('Server Engine v6 output can be installed by the MP4 installer and is idempotent', () => {
  const serverPath = path.join(__dirname, '..', 'server.js');
  const originalServer = fs.readFileSync(serverPath, 'utf8');

  // Use the repository's actual server source, not a shortened fixture, so
  // the test exercises the same patch sequence used by npm start and npm test.
  const serverAfterV6 = patchServerEngineV6(originalServer);
  assert.ok(serverAfterV6.includes(SERVER_ENGINE_V6_MARKER));
  assert.match(serverAfterV6, /const configuredGenerationLimit = Number\(process\.env\.STORYFORGE_GENERATION_LIMIT\);/);

  const serverAfterMp4 = patchMp4Server(serverAfterV6);
  assert.ok(serverAfterMp4.includes(MP4_MARKER));
  assert.match(serverAfterMp4, /STORYFORGE_GENERATION_LIMIT/);
  assert.match(serverAfterMp4, /\/api\/videos\/merge/);
  assert.match(serverAfterMp4, /GENERATION_LIMIT > 0 && recent\.length >= GENERATION_LIMIT/);

  // A second installation must not duplicate routes, imports, or limit code.
  assert.equal(patchMp4Server(serverAfterMp4), serverAfterMp4);
});
