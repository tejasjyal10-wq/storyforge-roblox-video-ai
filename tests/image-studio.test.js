'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createContinuityRouter } = require('../core/storyforge-continuity-api');

function makeResponse() {
  return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test('standalone image route validates prompts and returns an Agnes image URL', async () => {
  const routes = new Map();
  const express = { Router: () => ({ post: (path, handler) => routes.set(path, handler) }) };
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, options, body });
    if (String(url).endsWith('/v1/chat/completions')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: body.messages[1].content } }] }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ url: 'https://images.example.test/standalone.png' }] }) };
  };
  try {
    createContinuityRouter({ express, baseUrl: 'https://agnes.example.test', apiKey: 'test-key', imageModel: 'test-image-model' });
    const handler = routes.get('/generate');
    const missing = makeResponse();
    await handler({ body: { prompt: '   ' } }, missing);
    assert.equal(missing.statusCode, 400);

    const response = makeResponse();
    await handler({ body: { prompt: 'A floating island at sunset', style: 'Anime-inspired', aspectRatio: '16:9' } }, response);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.imageUrl, 'https://images.example.test/standalone.png');
    assert.equal(response.body.aspectRatio, '16:9');
    assert.equal(requests.length, 2, 'the Art Director and image provider should both be called');
    const imageRequest = requests.find(request => request.url.endsWith('/v1/images/generations'));
    assert.ok(imageRequest);
    assert.equal(imageRequest.body.model, 'test-image-model');
    assert.equal(imageRequest.body.extra_body.ratio, '16:9');
    assert.match(imageRequest.body.prompt, /A floating island at sunset/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('standalone image route reports missing Agnes credentials without leaking secrets', async () => {
  const routes = new Map();
  const express = { Router: () => ({ post: (path, handler) => routes.set(path, handler) }) };
  const originalFetch = global.fetch;
  global.fetch = async () => { throw new Error('fetch should not run without a key'); };
  const originalKey = process.env.AGNES_API_KEY;
  try {
    delete process.env.AGNES_API_KEY;
    createContinuityRouter({ express, baseUrl: 'https://agnes.example.test', apiKey: '', imageModel: 'test-image-model' });
    const response = makeResponse();
    await routes.get('/generate')({ body: { prompt: 'A quiet forest' } }, response);
    assert.equal(response.statusCode, 503);
    assert.match(response.body.error, /AGNES_API_KEY/);
    assert.doesNotMatch(response.body.error, /test-key/);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.AGNES_API_KEY;
    else process.env.AGNES_API_KEY = originalKey;
  }
});

test('Roblox style adds mandatory blocky game-art direction and rejects photorealism', async () => {
  const routes = new Map();
  const express = { Router: () => ({ post: (path, handler) => routes.set(path, handler) }) };
  const originalFetch = global.fetch;
  let sentPrompt = '';
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (String(url).endsWith('/v1/chat/completions')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: body.messages[1].content } }] }) };
    }
    sentPrompt = body.prompt;
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ url: 'https://images.example.test/roblox.png' }] }) };
  };
  try {
    createContinuityRouter({ express, baseUrl: 'https://agnes.example.test', apiKey: 'test-key', imageModel: 'test-image-model' });
    const response = makeResponse();
    await routes.get('/generate')({ body: { prompt: 'A player exploring a city', style: 'Roblox-inspired 3D' } }, response);
    assert.equal(response.body.ok, true);
    assert.match(sentPrompt, /ROBLOX GAME ART STYLE/);
    assert.match(sentPrompt, /blocky Roblox avatar characters/);
    assert.match(sentPrompt, /Avoid photorealism/);
    assert.doesNotMatch(sentPrompt, /\\\\n\\\\n/);
  } finally {
    global.fetch = originalFetch;
  }
});
