'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const MARKER = 'STORYFORGE_PLANNING_RESILIENCE_V1';
function replaceOnce(source, search, replacement, label) {
  const first = source.indexOf(search);
  if (first < 0) throw new Error(`Planning repair could not find ${label}. No files were changed.`);
  if (source.indexOf(search, first + search.length) >= 0) throw new Error(`Planning repair found duplicate ${label}. No files were changed.`);
  return source.slice(0, first) + replacement + source.slice(first + search.length);
}

function patchSupervisor(source) {
  if (source.includes(MARKER)) return source;
  let result = replaceOnce(source,
    "'use strict';",
    "'use strict';\nconst { requestStructuredJson } = require('../core/structured-json-retry');\n// " + MARKER + ": structured model output retry helper.",
    'structured JSON retry import');
  result = replaceOnce(result,
    "const architectOutput = await this.callChat({ role: 'Story Architect', system: architectSystem, user: architectUser, maxTokens: 6500, temperature: 0.15 });\n    const plan = this.normalizePlan(this.parseJson(architectOutput), sceneCount, visualStyle);",
    "const plan = await requestStructuredJson({\n      callChat: this.callChat, parseJson: this.parseJson, role: 'Story Architect',\n      system: architectSystem, user: architectUser, maxTokens: 6500, temperature: 0.15,\n      validate: value => this.normalizePlan(value, sceneCount, visualStyle)\n    });",
    'Story Architect JSON handling');
  result = replaceOnce(result,
    "      const raw = await this.callChat({\n        role: `Scene Production Agent ${index + 1}`,\n        system: messages.system,\n        user: messages.user,\n        maxTokens: 2600,\n        temperature: 0.2\n      });\n      const parsed = this.parseJson(raw);\n      const scenePrompt = normalizeScenePrompt(parsed, scene, index);",
    "      const scenePrompt = await requestStructuredJson({\n        callChat: this.callChat, parseJson: this.parseJson,\n        role: `Scene Production Agent ${index + 1}`, system: messages.system, user: messages.user,\n        maxTokens: 2600, temperature: 0.2,\n        validate: value => normalizeScenePrompt(value, scene, index)\n      });",
    'Scene Agent JSON handling');
  result = replaceOnce(result,
    "      const rawReview = await this.callChat({\n        role: 'Master Production Supervisor',\n        system: reviewSystem,\n        user: JSON.stringify(reviewPayload),\n        maxTokens: 5200,\n        temperature: 0.1\n      });\n      const review = normalizeReview(this.parseJson(rawReview), plan.scenes.length);",
    "      const review = await requestStructuredJson({\n        callChat: this.callChat, parseJson: this.parseJson, role: 'Master Production Supervisor',\n        system: reviewSystem, user: JSON.stringify(reviewPayload), maxTokens: 5200, temperature: 0.1,\n        validate: value => normalizeReview(value, plan.scenes.length)\n      });",
    'Master Supervisor JSON handling');
  return result;
}

function patchContinuityApi(source) {
  if (source.includes(MARKER)) return source;
  let result = replaceOnce(source,
    "const { MasterProductionSupervisor } = require('../agents/master-production-supervisor');",
    "const { MasterProductionSupervisor } = require('../agents/master-production-supervisor');\nconst { createStoryPlanningJobManager } = require('./story-planning-job-manager');\nconst " + MARKER + " = true;",
    'planning job manager import');
  result = replaceOnce(result,
    "    if (!content) throw new Error('Agnes returned an empty response for a production agent.');",
    "    if (!content) return '';",
    'empty model response retry handling');
  result = replaceOnce(result,
    "function createContinuityRouter({ express, baseUrl, apiKey, plannerModel = 'agnes-2.5-flash', imageModel = 'agnes-image-2.5-flash' } = {}) {",
    "function createContinuityRouter({ express, baseUrl, apiKey, plannerModel = 'agnes-2.5-flash', imageModel = 'agnes-image-2.5-flash', database } = {}) {",
    'router options');
  const before = `  const productionSupervisor = new MasterProductionSupervisor({
    callChat,
    parseJson: parseModelJson,
    normalizePlan,
    model: plannerModel,
    sceneConcurrency: 3
  });

  router.post('/plan', async (req, res) => {`;
  const after = `  const productionSupervisor = new MasterProductionSupervisor({
    callChat,
    parseJson: parseModelJson,
    normalizePlan,
    model: plannerModel,
    sceneConcurrency: 3
  });

  // ${MARKER}: persist planning independently of the browser request.
  const planningJobs = createStoryPlanningJobManager({ database, run: input => productionSupervisor.run(input), plannerModel });
  if (planningJobs.persistent) setImmediate(() => planningJobs.recover().catch(error => {
    console.error('[StoryForge planning] Startup recovery failed:', error.message);
  }));

  router.post('/plan-jobs', async (req, res) => {
    const storyIdea = cleanText(req.body?.storyIdea, '', 12000);
    if (!storyIdea) return res.status(400).json({ error: 'Please provide a story idea before planning scenes.' });
    let sceneCount;
    try { sceneCount = normalizeSceneCount(req.body?.sceneCount); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    const genres = Array.isArray(req.body?.genres)
      ? req.body.genres.map(value => cleanText(value, '', 80)).filter(Boolean).slice(0, 8).join(', ')
      : cleanText(req.body?.genre, 'Adventure', 160);
    const visualStyle = cleanText(req.body?.visualStyle, 'Roblox Cinematic', 160);
    const characterMode = cleanText(req.body?.characterMode, 'automatic', 40);
    const seconds = [4, 8, 12].includes(Number(req.body?.duration)) ? Number(req.body.duration) : 8;
    const continuityLock = req.body?.continuityLock !== false;
    const audio = req.body?.audio && typeof req.body.audio === 'object' && !Array.isArray(req.body.audio) ? req.body.audio : {};
    try {
      const job = await planningJobs.create({
        request: { storyIdea, sceneCount, genres, visualStyle, characterMode, seconds, continuityLock, audio },
        requestKey: cleanText(req.body?.requestKey, '', 500), plannerModel
      });
      return res.status(job.status === 'completed' ? 200 : 202).json({ ok: true, jobId: job.jobId, status: job.status, plannerModel, created: job.created });
    } catch (error) {
      console.error('[StoryForge planning] Could not create or resume planning job:', error.message);
      return res.status(503).json({ error: 'StoryForge could not save or resume the planning job. No video clips were submitted. Please retry.' });
    }
  });

  if (typeof router.get === 'function') router.get('/plan-jobs/:jobId', async (req, res) => {
    try {
      const job = await planningJobs.get(req.params.jobId);
      if (!job) return res.status(404).json({ error: 'Story-planning job not found.' });
      return res.json(job);
    } catch (error) {
      console.error('[StoryForge planning] Could not load planning job:', error.message);
      return res.status(503).json({ error: 'The saved story plan could not be loaded. Please reconnect and retry.' });
    }
  });

  router.post('/plan', async (req, res) => {`;
  return replaceOnce(result, before, after, 'planning job route insertion');
}

function patchJobStore(source) {
  if (source.includes(MARKER)) return source;
  let result = replaceOnce(source,
    "       WHERE j.status IN ('queued', 'processing', 'provider_submitted')\n       ORDER BY j.created_at ASC",
    "       WHERE j.status IN ('queued', 'processing', 'provider_submitted')\n         AND j.provider IS DISTINCT FROM 'storyforge-planner'\n       ORDER BY j.created_at ASC",
    'video job recovery filter');
  return replaceOnce(result, 'function createPostgresJobStore(database) {',
    `// ${MARKER}: planner rows are recovered by the planning worker, never as video jobs.\nfunction createPostgresJobStore(database) {`,
    'video job store marker');
}

function patchFrontend(source) {
  if (source.includes(MARKER)) return source;
  const oldState = `      version: 1, storyId: config.id, status: 'not_started', sceneCount: total,
      plan: null, referenceImageUrl: null, nextSceneIndex: 0, currentJobId: null,
      completedScenes: [], inFlightJobs: {}, sceneAttempts: {}, workerStatuses: {}, lastError: null
    };`;
  const newState = `      version: 2, storyId: config.id, status: 'not_started', sceneCount: total,
      plan: null, referenceImageUrl: null, nextSceneIndex: 0, currentJobId: null,
      completedScenes: [], inFlightJobs: {}, sceneAttempts: {}, workerStatuses: {}, lastError: null,
      planningJobId: null, planningRequestKey: '', planningAttempt: 0, planningFailed: false
    };
    if (typeof state.planningRequestKey !== 'string') state.planningRequestKey = '';
    if (!Number.isInteger(state.planningAttempt)) state.planningAttempt = 0;
    if (typeof state.planningFailed !== 'boolean') state.planningFailed = false;`;
  let result = replaceOnce(source, oldState, newState, 'saved planning state');
  const start = '    async function createPlan() {';
  const end = '\n\n    async function createReferenceSheet() {';
  const startIndex = result.indexOf(start);
  if (startIndex < 0) throw new Error('Planning repair could not find createPlan. No files were changed.');
  const endIndex = result.indexOf(end, startIndex);
  if (endIndex < 0) throw new Error('Planning repair could not find the end of createPlan. No files were changed.');
  const replacement = `    // ${MARKER}: use a persisted server job, so closing this tab does not cancel planning.
    async function createPlan() {
      setStatus('Connecting to the saved planning job…', 'working');
      state.status = 'planning';
      if (state.planningFailed) {
        state.planningAttempt = Math.max(1, Number(state.planningAttempt) || 1) + 1;
        state.planningRequestKey = '';
        state.planningJobId = null;
        state.planningFailed = false;
      }
      if (!state.planningRequestKey) {
        state.planningAttempt = Math.max(1, Number(state.planningAttempt) || 1);
        state.planningRequestKey = \`\${config.id}:supervised-plan:\${state.planningAttempt}\`;
      }
      persist();

      // Repeating this idempotent request recovers the same job if the first response was lost.
      const accepted = await api('/api/continuity/plan-jobs', {
        method: 'POST',
        body: JSON.stringify({
          requestKey: state.planningRequestKey, storyIdea: config.storyIdea, genres: config.genres,
          visualStyle: config.visualStyle, characterMode: config.characterMode, sceneCount: total,
          duration: seconds, continuityLock: config.continuityLock !== false, audio: config.audio || {}
        })
      });
      if (!accepted.jobId) throw new Error('The planning service did not return a saved job ID.');
      state.planningJobId = accepted.jobId;
      persist();

      const deadline = Date.now() + 45 * 60 * 1000;
      while (Date.now() < deadline) {
        const data = await api(\`/api/continuity/plan-jobs/\${encodeURIComponent(state.planningJobId)}\`);
        if (data.status === 'completed' && data.result) {
          const plan = data.result;
          if (!plan.movieBible || !Array.isArray(plan.scenes) || plan.scenes.length !== total || !Array.isArray(plan.scenePrompts) || plan.scenePrompts.length !== total || plan.agentReport?.supervisor?.status !== 'approved') {
            state.planningFailed = true;
            persist();
            throw new Error('The saved planner result is incomplete. No video clips were submitted. Start a new planning attempt.');
          }
          state.plan = { movieBible: plan.movieBible, scenes: plan.scenes, scenePrompts: plan.scenePrompts, agentReport: plan.agentReport, plannerModel: plan.plannerModel || data.plannerModel, supervisorModel: plan.supervisorModel };
          state.supervisorStatus = 'approved';
          state.status = 'planned';
          state.planningJobId = null;
          state.planningRequestKey = '';
          state.planningFailed = false;
          persist();
          renderMovieBible();
          return;
        }
        if (data.status === 'failed' || data.status === 'cancelled') {
          state.planningFailed = true;
          state.status = 'planning_failed';
          persist();
          throw new Error(data.error || 'Supervised story planning failed. Press retry to create a fresh planning attempt.');
        }
        setStatus('The server is planning and reviewing your scenes. You may leave this page; your planning job is saved.', 'working');
        await wait(2500);
      }
      state.status = 'planning_paused';
      persist();
      const paused = new Error('Planning is still running on the server. Your job is saved. Press RESUME STORY GENERATION to reconnect without creating a duplicate plan.');
      paused.monitoringPaused = true;
      throw paused;
    }`;
  result = result.slice(0, startIndex) + replacement + result.slice(endIndex);
  result = replaceOnce(result,
    "button.textContent = state.status === 'completed' ? 'GENERATE ANOTHER VERSION' : Object.keys(state.inFlightJobs || {}).length ? 'RESUME STORY GENERATION' : state.nextSceneIndex ? 'RETRY / CONTINUE STORY' : 'GENERATE STORY VIDEO';",
    "button.textContent = state.status === 'completed' ? 'GENERATE ANOTHER VERSION' : (!state.plan && state.planningFailed) ? 'RETRY STORY PLANNING' : (!state.plan && (state.planningJobId || state.planningRequestKey)) ? 'RESUME STORY PLANNING' : Object.keys(state.inFlightJobs || {}).length ? 'RESUME STORY GENERATION' : state.nextSceneIndex ? 'RETRY / CONTINUE STORY' : 'GENERATE STORY VIDEO';",
    'planning resume button label');
  result = replaceOnce(result,
    "} else if (Object.keys(state.inFlightJobs || {}).length || state.currentJobId || state.nextSceneIndex > 0 || state.plan) {\n      setProgress((state.completedScenes.length / total) * 100);\n      setStatus(`Saved story progress: ${state.completedScenes.length} of ${total} scene clips completed. Press RESUME STORY GENERATION to continue.`, 'info');\n      button.textContent = Object.keys(state.inFlightJobs || {}).length ? 'RESUME STORY GENERATION' : 'RETRY / CONTINUE STORY';",
    "} else if (Object.keys(state.inFlightJobs || {}).length || state.currentJobId || state.nextSceneIndex > 0 || state.plan || state.planningJobId || state.planningRequestKey || ['planning', 'planning_paused'].includes(state.status)) {\n      setProgress((state.completedScenes.length / total) * 100);\n      const planningResume = !state.plan && Boolean(state.planningJobId || state.planningRequestKey);\n      const planningRetry = !state.plan && state.planningFailed;\n      setStatus(planningRetry ? 'The previous planning attempt failed. Press RETRY STORY PLANNING to start a fresh attempt.' : planningResume ? 'A supervised planning job is saved on the server. Press RESUME STORY PLANNING to reconnect.' : `Saved story progress: ${state.completedScenes.length} of ${total} scene clips completed. Press RESUME STORY GENERATION to continue.`, 'info');\n      button.textContent = planningRetry ? 'RETRY STORY PLANNING' : planningResume ? 'RESUME STORY PLANNING' : Object.keys(state.inFlightJobs || {}).length ? 'RESUME STORY GENERATION' : 'RETRY / CONTINUE STORY';",
    'saved planning resume state');
  return result;
}

function applyStoryPlanningPatches(root = __dirname) {
  const files = [
    ['agents/master-production-supervisor.js', patchSupervisor],
    ['core/storyforge-continuity-api.js', patchContinuityApi],
    ['core/postgres-job-store.js', patchJobStore],
    ['public/storyforge-continuity.js', patchFrontend]
  ];
  const changes = [];
  for (const [relative, transform] of files) {
    const full = path.join(root, relative);
    if (!fs.existsSync(full)) throw new Error(`Required StoryForge file is missing: ${relative}`);
    const before = fs.readFileSync(full, 'utf8');
    const after = transform(before);
    changes.push({ full, before, after, relative });
  }
  // On the real repository, parse every transformed JavaScript file before
  // changing any source file. A stale or incompatible source tree fails closed.
  if (path.resolve(root) === path.resolve(__dirname)) {
    for (const item of changes) new vm.Script(item.after, { filename: item.relative });
  }
  // Validate every target before writing any target.
  for (const item of changes) {
    if (item.before === item.after) continue;
    const temporary = `${item.full}.planning-repair-tmp`;
    fs.writeFileSync(temporary, item.after, 'utf8');
    fs.renameSync(temporary, item.full);
  }
  return changes.filter(item => item.before !== item.after).map(item => item.relative);
}

if (require.main === module) {
  try {
    const changed = applyStoryPlanningPatches();
    console.log(changed.length
      ? `[StoryForge] Planning resilience patch applied to: ${changed.join(', ')}`
      : '[StoryForge] Planning resilience patch is already applied.');
  } catch (error) {
    console.error(`[StoryForge] Planning repair stopped safely: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  applyStoryPlanningPatches, patchSupervisor, patchContinuityApi, patchJobStore, patchFrontend, replaceOnce
};
