'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
function makeExpress() {
  const routes = [];
  const app = {
    routes,
    use() {},
    get(route, handler) { routes.push({ method: 'get', route, handler }); },
    post(route, handler) { routes.push({ method: 'post', route, handler }); },
    listen() { throw new Error('listen should not run during import tests'); }
  };
  const express = () => app;
  express.json = () => (_req, _res, next) => next && next();
  express.static = () => (_req, _res, next) => next && next();
  express.Router = () => ({ use() {}, get() {}, post() {}, delete() {} });
  express.app = app;
  return express;
}
test('server module registers key API routes without starting a listener', () => {
  const expressStub = makeExpress();
  class FakePool { constructor() {} async query() { return { rows: [{ ok: 1 }] }; } async end() {} on() {} }
  Module._load = function(request, parent, isMain) {
    if (request === 'express') return expressStub;
    if (request === 'pg') return { Pool: FakePool };
    return originalLoad.call(this, request, parent, isMain);
  };
  const oldDb = process.env.DATABASE_URL;
  const oldKey = process.env.AGNES_API_KEY;
  delete process.env.DATABASE_URL;
  delete process.env.AGNES_API_KEY;
  try {
    const file = require.resolve('../server');
    delete require.cache[file];
    require('../server');
    const paths = expressStub.app.routes.map(r => `${r.method} ${r.route}`);
    assert.ok(paths.includes('get /api/health'));
    assert.ok(paths.includes('post /api/generate'));
    assert.ok(paths.includes('get /api/jobs/:jobId'));
    assert.ok(paths.includes('post /api/storyforge'));
  } finally {
    Module._load = originalLoad;
    if (oldDb === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = oldDb;
    if (oldKey === undefined) delete process.env.AGNES_API_KEY; else process.env.AGNES_API_KEY = oldKey;
  }
});
