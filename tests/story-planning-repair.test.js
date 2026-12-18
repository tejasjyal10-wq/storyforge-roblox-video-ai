'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStoryPlanningJobManager } = require('../core/story-planning-job-manager');
const { requestStructuredJson } = require('../core/structured-json-retry');
const { requestChatCompletion } = require('../core/storyforge-continuity-api');
const { applyStoryPlanningPatches } = require('../apply-story-planning-repair');

const validPlan = {
  movieBible: {
    title: 'A Light in the Rain', worldDescription: 'A stylized animated town.',
    visualStyle: 'Roblox Cinematic', colorPalette: 'Blue and warm gold',
    globalContinuityRules: ['Keep the town and cast consistent.'],
    characters: [], locations: [], props: []
  },
  scenes: [{
    number: 1, title: 'The Signal', setting: 'A quiet town square', action: 'A character follows a glowing signal.',
    camera: 'Slow tracking shot', emotionalTone: 'Curious', characterIds: [], locationId: '',
    propIds: [], continuityFromPrevious: 'Opening scene.', characterChanges: [], endingFrameGoal: 'The signal points toward the station.'
  }],
  scenePrompts: [{ sceneNumber: 1, title: 'The Signal', prompt: 'A character follows the glowing signal.' }],
  agentReport: { supervisor: { status: 'approved' } }
};

async function waitForStatus(manager, jobId, expected, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await manager.get(jobId);
    if (job?.status === expected) return job;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Planning job did not reach ${expected} before timeout.`);
}

test('planning jobs survive a browser-style disconnect and can be reattached by request key', async () => {
  let calls = 0;
  const manager = createStoryPlanningJobManager({
    database: { configured: false },
    logger: { warn() {}, error() {} },
    run: async () => { calls += 1; await new Promise(resolve => setTimeout(resolve, 15)); return validPlan; }
  });
  const request = { storyIdea: 'A character follows a signal.', sceneCount: 1 };
  const created = await manager.create({ request, requestKey: 'story-demo:attempt-1', plannerModel: 'test-model' });
  const reattached = await manager.create({ request, requestKey: 'story-demo:attempt-1', plannerModel: 'test-model' });
  assert.equal(reattached.jobId, created.jobId);
  const complete = await waitForStatus(manager, created.jobId, 'completed');
  assert.equal(calls, 1, 'reattaching must not start a duplicate planning run');
  assert.equal(complete.result.scenes.length, 1);
  assert.equal(complete.result.scenePrompts.length, 1);
});

test('failed planning attempt can be restarted with a new idempotency key', async () => {
  let calls = 0;
  const manager = createStoryPlanningJobManager({
    database: { configured: false },
    logger: { warn() {}, error() {} },
    run: async () => {
      calls += 1;
      if (calls === 1) throw new Error('invalid JSON from test model');
      return validPlan;
    }
  });
  const request = { storyIdea: 'A character follows a signal.', sceneCount: 1 };
  const first = await manager.create({ request, requestKey: 'story-demo:attempt-1' });
  const failed = await waitForStatus(manager, first.jobId, 'failed');
  assert.match(failed.error, /invalid JSON/);
  const second = await manager.create({ request, requestKey: 'story-demo:attempt-2' });
  assert.notEqual(second.jobId, first.jobId);
  const complete = await waitForStatus(manager, second.jobId, 'completed');
  assert.equal(complete.status, 'completed');
  assert.equal(calls, 2);
});

test('PostgreSQL-backed planning jobs are saved and read back from sf_jobs', async () => {
  const rows = new Map();
  let insertCount = 0;
  const uuid = 'a12b3456-7890-4123-8123-123456789abc';
  const db = {
    configured: true,
    async query(sql, params = []) {
      if (sql.includes('INSERT INTO sf_jobs')) {
        insertCount += 1;
        const [prompt, settingsText, provider, maxAttempts, idempotencyKey] = params;
        const row = { id: uuid, prompt, provider, max_attempts: maxAttempts, idempotency_key: idempotencyKey,
          status: 'queued', settings: JSON.parse(settingsText), error_message: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
        rows.set(uuid, row);
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO sf_job_events')) return { rows: [{ id: 1 }] };
      if (sql.includes('WHERE idempotency_key')) {
        const row = [...rows.values()].find(item => item.idempotency_key === params[0] && item.provider === params[1]);
        return { rows: row ? [row] : [] };
      }
      if (sql.includes('UPDATE sf_jobs')) {
        const row = rows.get(params[0]);
        if (!row) return { rows: [] };
        row.status = params[1]; row.settings = JSON.parse(params[2]); row.error_message = params[3]; row.updated_at = new Date().toISOString();
        return { rows: [row] };
      }
      if (sql.includes('WHERE id = $1::uuid AND provider')) {
        const row = rows.get(params[0]);
        return { rows: row && row.provider === params[1] ? [row] : [] };
      }
      if (sql.includes('WHERE provider = $1 AND status')) return { rows: [] };
      throw new Error(`Unexpected SQL in test: ${sql}`);
    }
  };
  const manager = createStoryPlanningJobManager({ database: db, run: async () => validPlan });
  const created = await manager.create({ request: { storyIdea: 'Saved story', sceneCount: 1 }, requestKey: 'saved-story-1' });
  const complete = await waitForStatus(manager, created.jobId, 'completed');
  assert.equal(insertCount, 1);
  assert.equal(rows.get(uuid).provider, 'storyforge-planner');
  assert.equal(complete.result.movieBible.title, 'A Light in the Rain');
});

test('queued or interrupted PostgreSQL planning jobs are resumed after server startup', async () => {
  const uuid = 'b12b3456-7890-4123-8123-123456789abc';
  const row = {
    id: uuid, provider: 'storyforge-planner', status: 'processing',
    settings: { request: { storyIdea: 'Resume this story', sceneCount: 1 }, plannerModel: 'test-model', progress: 30 },
    error_message: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString()
  };
  let runs = 0;
  const db = {
    configured: true,
    async query(sql, params = []) {
      if (sql.includes('WHERE provider = $1 AND status')) return { rows: row.status === 'processing' || row.status === 'queued' ? [row] : [] };
      if (sql.includes('UPDATE sf_jobs')) {
        row.status = params[1]; row.settings = JSON.parse(params[2]); row.error_message = params[3]; row.updated_at = new Date().toISOString();
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO sf_job_events')) return { rows: [{ id: 1 }] };
      if (sql.includes('WHERE id = $1::uuid AND provider')) return { rows: row.id === params[0] && row.provider === params[1] ? [row] : [] };
      throw new Error(`Unexpected SQL in recovery test: ${sql}`);
    }
  };
  const manager = createStoryPlanningJobManager({ database: db, run: async () => { runs += 1; return validPlan; }, logger: { warn() {}, error() {} } });
  const recovered = await manager.recover();
  assert.equal(recovered.recovered, 1);
  const complete = await waitForStatus(manager, uuid, 'completed');
  assert.equal(runs, 1);
  assert.equal(complete.result.scenes.length, 1);
});

test('chat completion prefers JSON mode and caches unsupported-provider fallback', async () => {
  const state = {};
  const requests = [];
  const providerRequest = async (url, body) => {
    requests.push({ url, body });
    if (requests.length === 1) {
      const error = new Error('Agnes 400: unsupported response_format json_object');
      error.status = 400;
      throw error;
    }
    return { choices: [{ message: { content: '{"valid":true}' }, finish_reason: 'stop' }] };
  };

  const first = await requestChatCompletion(providerRequest, 'https://example.test/chat', { model: 'test', messages: [] }, state);
  assert.equal(first.choices[0].message.content, '{"valid":true}');
  assert.deepEqual(requests[0].body.response_format, { type: 'json_object' });
  assert.equal(requests[1].body.response_format, undefined);
  assert.equal(state.jsonModeSupported, false);

  await requestChatCompletion(providerRequest, 'https://example.test/chat', { model: 'test', messages: [] }, state);
  assert.equal(requests.length, 3, 'unsupported JSON mode should not be retried on every model call');
  assert.equal(requests[2].body.response_format, undefined);
});

test('chat completion keeps JSON mode enabled when the provider accepts it', async () => {
  let requestBody;
  const state = {};
  await requestChatCompletion(async (_url, body) => {
    requestBody = body;
    return { choices: [{ message: { content: '{"valid":true}' }, finish_reason: 'stop' }] };
  }, 'https://example.test/chat', { model: 'test', messages: [] }, state);
  assert.deepEqual(requestBody.response_format, { type: 'json_object' });
  assert.equal(state.jsonModeSupported, true);
});

test('structured model output retries malformed JSON and validates the recovered object', async () => {
  let calls = 0;
  const value = await requestStructuredJson({
    role: 'Story Architect',
    system: 'Return JSON only.',
    user: 'Create a plan.',
    parseJson: JSON.parse,
    validate: parsed => {
      if (!parsed || parsed.valid !== true) throw new Error('The response schema is incomplete.');
      return parsed;
    },
    callChat: async request => {
      calls += 1;
      if (calls === 1) return '{bad json';
      assert.match(request.system, /STRICT JSON RECOVERY/);
      assert.match(request.user, /STRICT JSON RECOVERY/);
      assert.doesNotMatch(request.user, /bad json/);
      return JSON.stringify({ valid: true, scenes: [1] });
    }
  });
  assert.deepEqual(value, { valid: true, scenes: [1] });
  assert.equal(calls, 2);
});

test('structured model output retries schema failures and stops after the configured limit', async () => {
  let calls = 0;
  await assert.rejects(requestStructuredJson({
    role: 'Scene Production Agent 1',
    parseJson: JSON.parse,
    maxAttempts: 2,
    validate: () => { throw new Error('scenePrompt is required'); },
    callChat: async () => { calls += 1; return JSON.stringify({ wrong: true }); }
  }), /did not return valid JSON after 2 attempt/);
  assert.equal(calls, 2);
});

test('planning repair patcher is safe on missing anchors and idempotent after patching', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storyforge-planning-repair-'));
  try {
    for (const dir of ['agents', 'core', 'public']) fs.mkdirSync(path.join(root, dir), { recursive: true });
    const supervisor = `'use strict';\nclass MasterProductionSupervisor {
const architectOutput = await this.callChat({ role: 'Story Architect', system: architectSystem, user: architectUser, maxTokens: 6500, temperature: 0.15 });
    const plan = this.normalizePlan(this.parseJson(architectOutput), sceneCount, visualStyle);
      const raw = await this.callChat({
        role: \`Scene Production Agent \${index + 1}\`,
        system: messages.system,
        user: messages.user,
        maxTokens: 2600,
        temperature: 0.2
      });
      const parsed = this.parseJson(raw);
      const scenePrompt = normalizeScenePrompt(parsed, scene, index);
      const rawReview = await this.callChat({
        role: 'Master Production Supervisor',
        system: reviewSystem,
        user: JSON.stringify(reviewPayload),
        maxTokens: 5200,
        temperature: 0.1
      });
      const review = normalizeReview(this.parseJson(rawReview), plan.scenes.length);
`;
    const api = `const { MasterProductionSupervisor } = require('../agents/master-production-supervisor');
async function callChat() {
    const content = '{}';
    if (!content) throw new Error('Agnes returned an empty response for a production agent.');
    return content;
  }
function createContinuityRouter({ express, baseUrl, apiKey, plannerModel = 'agnes-2.5-flash', imageModel = 'agnes-image-2.5-flash' } = {}) {
  const productionSupervisor = new MasterProductionSupervisor({
    callChat,
    parseJson: parseModelJson,
    normalizePlan,
    model: plannerModel,
    sceneConcurrency: 3
  });

  router.post('/plan', async (req, res) => {`;
    const store = `function createPostgresJobStore(database) {
       WHERE j.status IN ('queued', 'processing', 'provider_submitted')
       ORDER BY j.created_at ASC`;
    const frontend = `      version: 1, storyId: config.id, status: 'not_started', sceneCount: total,
      plan: null, referenceImageUrl: null, nextSceneIndex: 0, currentJobId: null,
      completedScenes: [], inFlightJobs: {}, sceneAttempts: {}, workerStatuses: {}, lastError: null
    };
    async function createPlan() {
      setStatus('Planning');
      state.status = 'planning';
      persist();
    }

    async function createReferenceSheet() {
    }
    button.textContent = state.status === 'completed' ? 'GENERATE ANOTHER VERSION' : Object.keys(state.inFlightJobs || {}).length ? 'RESUME STORY GENERATION' : state.nextSceneIndex ? 'RETRY / CONTINUE STORY' : 'GENERATE STORY VIDEO';
    if (state.status === 'completed') {
    } else if (Object.keys(state.inFlightJobs || {}).length || state.currentJobId || state.nextSceneIndex > 0 || state.plan) {
      setProgress((state.completedScenes.length / total) * 100);
      setStatus(\`Saved story progress: \${state.completedScenes.length} of \${total} scene clips completed. Press RESUME STORY GENERATION to continue.\`, 'info');
      button.textContent = Object.keys(state.inFlightJobs || {}).length ? 'RESUME STORY GENERATION' : 'RETRY / CONTINUE STORY';
    } else {
    }`;
    fs.writeFileSync(path.join(root, 'agents/master-production-supervisor.js'), supervisor);
    fs.writeFileSync(path.join(root, 'core/storyforge-continuity-api.js'), api);
    fs.writeFileSync(path.join(root, 'core/postgres-job-store.js'), store);
    fs.writeFileSync(path.join(root, 'public/storyforge-continuity.js'), frontend);
    const changed = applyStoryPlanningPatches(root);
    assert.equal(changed.length, 4);
    assert.deepEqual(applyStoryPlanningPatches(root), []);
    for (const relative of ['agents/master-production-supervisor.js', 'core/storyforge-continuity-api.js', 'core/postgres-job-store.js', 'public/storyforge-continuity.js']) {
      assert.match(fs.readFileSync(path.join(root, relative), 'utf8'), /STORYFORGE_PLANNING_RESILIENCE_V1/);
    }
    const patchedSupervisor = fs.readFileSync(path.join(root, 'agents/master-production-supervisor.js'), 'utf8');
    assert.ok(patchedSupervisor.includes("require('../core/structured-json-retry')"));
    assert.equal((patchedSupervisor.match(/requestStructuredJson\(/g) || []).length, 3);
    const patchedFrontend = fs.readFileSync(path.join(root, 'public/storyforge-continuity.js'), 'utf8');
    assert.match(patchedFrontend, /RESUME STORY PLANNING/);
    assert.match(patchedFrontend, /plan-jobs/);
    assert.match(patchedFrontend, /planningRequestKey/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
