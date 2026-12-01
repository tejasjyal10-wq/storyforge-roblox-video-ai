'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { applyStoryPlanningPatches } = require('./apply-story-planning-repair');

const ROOT = __dirname;
const MARKER = 'STORYFORGE_CONTINUITY_ENGINE_V1';

function replaceOnce(source, search, replacement, label) {
  if (!source.includes(search)) throw new Error(`Continuity installer could not find the expected ${label} section. No files were changed.`);
  return source.replace(search, replacement);
}

function patchServer(source) {
  if (source.includes(MARKER)) return source;
  const edits = [
    ["const { splitStoryIntoScenes } = require('./storyforge-local-planner');", "const { splitStoryIntoScenes } = require('./storyforge-local-planner');\n// STORYFORGE_CONTINUITY_ENGINE_V1: continuity API module\nconst { createContinuityRouter } = require('./core/storyforge-continuity-api');", 'continuity import'],
    ['const GENERATION_LIMIT = 3;', 'const GENERATION_LIMIT = 12; // Up to 10 scene clips plus room for retries/new standalone clips per hour.', 'generation limit'],
    ['versionId: job.versionId || null,', "versionId: job.versionId || null,\n    referenceImages: Array.isArray(job.referenceImages) ? job.referenceImages.slice(0, 5) : [],", 'persisted reference settings'],
    ["body: JSON.stringify({ model: MODEL, prompt: job.prompt, mode: 'text', seconds: String(job.seconds), size: '720P', aspect_ratio: job.aspectRatio })", "body: JSON.stringify({\n          model: MODEL, prompt: job.prompt,\n          mode: Array.isArray(job.referenceImages) && job.referenceImages.length ? 'reference' : 'text',\n          ...(Array.isArray(job.referenceImages) && job.referenceImages.length ? { images: job.referenceImages.slice(0, 5) } : {}),\n          seconds: String(job.seconds), size: '720P', aspect_ratio: job.aspectRatio\n        })", 'video reference-mode request'],
    ["async function createJob({ prompt, seconds = 8, aspectRatio = '16:9', videoKey = null, version = null }) {", "async function createJob({ prompt, seconds = 8, aspectRatio = '16:9', videoKey = null, version = null, referenceImages = [] }) {", 'job creation signature'],
    ["jobId: id('sf'), model: MODEL, prompt, seconds, aspectRatio,", "jobId: id('sf'), model: MODEL, prompt, seconds, aspectRatio,\n    referenceImages: Array.isArray(referenceImages) ? referenceImages.filter(isSafeHttpUrl).slice(0, 5) : [],", 'job reference storage'],
    ["const providerReady = () => Boolean(KEY && KEY.trim());", "const providerReady = () => Boolean(KEY && KEY.trim());\n\n// STORYFORGE_CONTINUITY_ENGINE_V1: AI story planning and shared character-reference routes.\napp.use('/api/continuity', createContinuityRouter({\n  express, baseUrl: BASE, apiKey: KEY, database: sharedPostgresStore,\n  plannerModel: process.env.AGNES_PLANNER_MODEL || 'agnes-2.5-flash',\n  imageModel: process.env.AGNES_IMAGE_MODEL || 'agnes-image-2.5-flash'\n}));", 'route mount'],
    ["const aspectRatio = ['16:9', '9:16', '1:1'].includes(req.body?.aspect_ratio) ? req.body.aspect_ratio : '16:9';", "const aspectRatio = ['16:9', '9:16', '1:1'].includes(req.body?.aspect_ratio) ? req.body.aspect_ratio : '16:9';\n  const rawReferenceImages = req.body?.reference_images;\n  if (rawReferenceImages !== undefined && (!Array.isArray(rawReferenceImages) || rawReferenceImages.length > 5 || rawReferenceImages.some(image => !isSafeHttpUrl(image)))) {\n    return res.status(400).json({ error: 'Reference images must be an array of up to five HTTP(S) image URLs.' });\n  }\n  const referenceImages = Array.isArray(rawReferenceImages) ? rawReferenceImages : [];", 'reference image validation'],
    ['const job = await createJob({ prompt, seconds, aspectRatio });', 'const job = await createJob({ prompt, seconds, aspectRatio, referenceImages });', 'generation job creation']
  ];
  let result = source;
  for (const [search, replacement, label] of edits) {
    if (label === 'route mount') {
      if (result.includes('// STORYFORGE_CONTINUITY_ENGINE_V1: AI story planning')) continue;
      if (!result.includes(search)) throw new Error(`Continuity installer could not find the expected ${label} section. No files were changed.`);
      result = result.replace(search, replacement);
    } else {
      result = replaceOnce(result, search, replacement, label);
    }
  }
  return result;
}

function patchLifecycle(source) {
  if (source.includes(MARKER)) return source;
  const anchor = 'versionId: settings.versionId || undefined,';
  const replacement = `${anchor}\n    // ${MARKER}: resume queued reference-based submissions after a restart.\n    referenceImages: Array.isArray(settings.referenceImages) ? settings.referenceImages.filter(url => typeof url === 'string' && /^https?:\\/\\//i.test(url)).slice(0, 5) : [],`;
  if (!source.includes(anchor)) throw new Error('Continuity installer could not find the persisted-job recovery section. No files were changed.');
  return source.replace(anchor, replacement);
}

function patchHtml(source, scriptName) {
  let result = source;
  if (scriptName === 'storyforge-continuity.js') {
    const oldStudioMessage = 'The connected Agnes video endpoint currently supports one clip of 4, 8, or 12 seconds. Longer multi-clip story assembly is not connected yet.';
    const previousPatchedMessage = 'Each scene uses a separate 4, 8, or 12-second clip. StoryForge plans scenes first and generates them sequentially with shared character continuity.';
    const currentStudioMessage = 'Each scene is a separate 4, 8, or 12-second clip. StoryForge plans the full movie, reviews every scene with the Master Supervisor, and uses controlled parallel video workers.';
    if (result.includes(oldStudioMessage)) result = result.replace(oldStudioMessage, currentStudioMessage);
    if (result.includes(previousPatchedMessage)) result = result.replace(previousPatchedMessage, currentStudioMessage);
  }
  if (result.includes(scriptName)) return result;
  const anchor = '</body>';
  if (!result.includes(anchor)) throw new Error(`Continuity installer could not find the end of ${scriptName === 'storyforge-continuity.js' ? 'Studio' : 'Production'} HTML. No files were changed.`);
  return result.replace(anchor, `  <script src="/${scriptName}"></script>\n${anchor}`);
}

function applyContinuityPatches(root = ROOT) {
  // Startup/test scripts run this before server.js is loaded. Temp-fixture tests
  // only exercise the legacy installer and do not mutate unrelated fixture files.
  if (path.resolve(root) === path.resolve(ROOT)) applyStoryPlanningPatches(root);
  const files = [
    ['server.js', patchServer],
    ['core/postgres-job-lifecycle.js', patchLifecycle],
    ['public/studio.html', source => patchHtml(source, 'storyforge-continuity.js')],
    ['public/production.html', source => patchHtml(source, 'storyforge-continuity.js')]
  ];
  const changes = [];
  for (const [relative, transform] of files) {
    const full = path.join(root, relative);
    if (!fs.existsSync(full)) throw new Error(`Required StoryForge file is missing: ${relative}`);
    const before = fs.readFileSync(full, 'utf8');
    const after = transform(before);
    changes.push({ full, before, after });
  }
  // Parse deployment-time changes before writing. Temp-fixture tests keep
  // exercising the transform helpers without requiring complete source files.
  if (path.resolve(root) === path.resolve(ROOT)) {
    for (const item of changes) {
      if (item.full.endsWith('.js')) new vm.Script(item.after, { filename: path.relative(root, item.full) });
    }
  }
  // All transforms are validated before any file is written.
  for (const item of changes) {
    if (item.before === item.after) continue;
    const temporary = `${item.full}.continuity-tmp`;
    fs.writeFileSync(temporary, item.after, 'utf8');
    fs.renameSync(temporary, item.full);
  }
  return changes.filter(item => item.before !== item.after).map(item => path.relative(root, item.full));
}

if (require.main === module) {
  try {
    const changed = applyContinuityPatches();
    console.log(changed.length
      ? `[StoryForge] Continuity Engine patch applied to: ${changed.join(', ')}`
      : '[StoryForge] Continuity Engine patches already applied.');
  } catch (error) {
    console.error(`[StoryForge] Continuity Engine installation stopped safely: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { applyContinuityPatches, patchServer, patchLifecycle, patchHtml };
