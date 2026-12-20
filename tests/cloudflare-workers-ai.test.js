'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DEFAULT_TEXT_MODEL,
  DEFAULT_IMAGE_MODEL,
  generateText,
  generateImage
} = require('../core/cloudflare-workers-ai');
const { applyCloudflareAiPatches } = require('../apply-storyforge-cloudflare-ai-v1');

const originalFetch = global.fetch;
const environmentKeys = [
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_TEXT_MODEL',
  'CLOUDFLARE_IMAGE_MODEL'
];
const originalEnvironment = Object.fromEntries(environmentKeys.map(key => [key, process.env[key]]));

test.afterEach(() => {
  global.fetch = originalFetch;
  for (const key of environmentKeys) {
    if (originalEnvironment[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnvironment[key];
  }
});

test('generateText calls the default Gemma model through the Cloudflare REST API', async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = 'a'.repeat(32);
  process.env.CLOUDFLARE_API_TOKEN = 'test-token-not-real';
  delete process.env.CLOUDFLARE_TEXT_MODEL;
  let request;
  global.fetch = async (url, options) => {
    request = { url: String(url), options };
    return new Response(JSON.stringify({ success: true, result: { response: '{"title":"Test"}' } }), { status: 200 });
  };

  const result = await generateText({ messages: [{ role: 'user', content: 'Return JSON.' }], maxTokens: 100 });
  assert.equal(result, '{"title":"Test"}');
  assert.equal(request.url, `https://api.cloudflare.com/client/v4/accounts/${'a'.repeat(32)}/ai/run/${DEFAULT_TEXT_MODEL}`);
  assert.equal(request.options.headers.Authorization, 'Bearer test-token-not-real');
  assert.deepEqual(JSON.parse(request.options.body).messages, [{ role: 'user', content: 'Return JSON.' }]);
});

test('generateImage decodes FLUX base64 image bytes', async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = 'b'.repeat(32);
  process.env.CLOUDFLARE_API_TOKEN = 'test-token-not-real';
  delete process.env.CLOUDFLARE_IMAGE_MODEL;
  const expected = Buffer.from('small test jpeg payload');
  global.fetch = async (url, options) => {
    assert.ok(String(url).endsWith(`/ai/run/${DEFAULT_IMAGE_MODEL}`));
    assert.equal(JSON.parse(options.body).steps, 4);
    return new Response(JSON.stringify({ success: true, result: { image: expected.toString('base64') } }), { status: 200 });
  };

  const image = await generateImage({ prompt: 'A fictional animated character portrait.' });
  assert.deepEqual(image.buffer, expected);
  assert.equal(image.mimeType, 'image/jpeg');
});

test('missing Cloudflare credentials fails without sending a request', async () => {
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_API_TOKEN;
  let called = false;
  global.fetch = async () => { called = true; throw new Error('fetch should not run'); };

  await assert.rejects(
    generateText({ messages: [{ role: 'user', content: 'test' }] }),
    error => error.status === 503 && /CLOUDFLARE_ACCOUNT_ID/.test(error.message)
  );
  assert.equal(called, false);
});


test('the Cloudflare installer patches only the intended backend files and is idempotent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storyforge-cloudflare-test-'));
  fs.mkdirSync(path.join(root, 'core'));
  try {
    fs.writeFileSync(path.join(root, 'core/library-router.js'), `"use strict";
const express = require("express");
const crypto = require("crypto");
function setup() {
  function buildArtworkPrompt(character, style) {
    const tags = Array.isArray(character.tags) ? character.tags.join(", ") : "";
    return [ "prompt", style, tags ].join("\\n");
  }

  router.get("/status", async (_request, response) => {});
  router.post("/characters/:id/artwork", async (request, response) => {});
  router.delete("/characters/:id", async (request, response) => {});
}`);
    fs.writeFileSync(path.join(root, 'core/storyforge-continuity-api.js'), `'use strict';
const { MasterProductionSupervisor } = require('../agents/master-production-supervisor');
function buildCharacterReferencePrompt(movieBible) {
  return 'some prompt';
}
function createContinuityRouter({ express, baseUrl, apiKey, plannerModel = 'agnes-2.5-flash', imageModel = 'agnes-image-2.5-flash', database } = {}) {
  const router = express.Router();
  const chatResponseFormatState = {};
  const base = String(baseUrl || 'https://apihub.agnes-ai.com').replace(/\\/$/, '');
  async function providerRequest(url, body) {
    if (!apiKey || !String(apiKey).trim()) throw new Error('Agnes API is not configured.');
  }
  async function callChat({ system, user, maxTokens = 3500, temperature = 0.15 } = {}) {}
  router.post('/plan', async (req, res) => {
    try {} catch (error) {
      return res.status(502).json({ error: \`Supervised story planning failed: \${error.message}\` });
    }
  });
  router.post('/reference', async (req, res) => {});
  return router;
}`);
    fs.writeFileSync(path.join(root, 'core/storyforge-brain-engine.js'), `async function run() {
    const shouldUsePolo = poloBrain && poloBrain.configured &&
      (strictPoloMode || (!explicitBrainMode && !['agnes', 'legacy'].includes(providerMode)));
}`);
    fs.writeFileSync(path.join(root, 'apply-storyforge-brain-engine-v3.js'), `const MARKER = 'STORYFORGE_DUAL_BRAIN_ENGINE_V3';
function patchPackageJson(source) {
  const pkg = JSON.parse(source);
  pkg.scripts = pkg.scripts || {};
  pkg.scripts.start = 'node apply-storyforge-brain-engine-v3.js && node server.js';
  pkg.scripts.test = 'node apply-storyforge-brain-engine-v3.js && node --test';
  return source;
}`);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { start: 'old', test: 'old' } }, null, 2));

    const changed = applyCloudflareAiPatches(root);
    assert.deepEqual(changed, [
      'core/library-router.js',
      'core/storyforge-continuity-api.js',
      'core/storyforge-brain-engine.js',
      'apply-storyforge-brain-engine-v3.js',
      'package.json'
    ]);
    assert.match(fs.readFileSync(path.join(root, 'core/library-router.js'), 'utf8'), /generateImage/);
    assert.match(fs.readFileSync(path.join(root, 'core/storyforge-continuity-api.js'), 'utf8'), /@cf\/google\/gemma-4-26b-a4b-it/);
    assert.match(fs.readFileSync(path.join(root, 'core/storyforge-brain-engine.js'), 'utf8'), /strictPoloMode;/);
    assert.match(fs.readFileSync(path.join(root, 'apply-storyforge-brain-engine-v3.js'), 'utf8'), /apply-storyforge-cloudflare-ai-v1\.js/);
    assert.match(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), /apply-storyforge-cloudflare-ai-v1\.js/);
    assert.deepEqual(applyCloudflareAiPatches(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
