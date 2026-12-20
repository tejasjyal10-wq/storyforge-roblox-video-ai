'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const MARKER = 'STORYFORGE_CLOUDFLARE_AI_V1';

function replaceOnce(source, search, replacement, label) {
  const first = source.indexOf(search);
  if (first < 0) throw new Error(`Cloudflare AI installer could not find ${label}. No files were changed.`);
  if (source.indexOf(search, first + search.length) >= 0) {
    throw new Error(`Cloudflare AI installer found duplicate ${label}. No files were changed.`);
  }
  return source.slice(0, first) + replacement + source.slice(first + search.length);
}

function replaceBetween(source, start, end, replacement, label) {
  const first = source.indexOf(start);
  if (first < 0) throw new Error(`Cloudflare AI installer could not find the start of ${label}. No files were changed.`);
  const last = source.indexOf(end, first + start.length);
  if (last < 0) throw new Error(`Cloudflare AI installer could not find the end of ${label}. No files were changed.`);
  if (source.indexOf(start, first + start.length) >= 0) {
    throw new Error(`Cloudflare AI installer found duplicate starts for ${label}. No files were changed.`);
  }
  return source.slice(0, first) + replacement + '\n\n' + source.slice(last);
}

function patchLibraryRouter(source) {
  if (source.includes(MARKER)) return source;
  let result = replaceOnce(
    source,
    'const crypto = require("crypto");',
    `const crypto = require("crypto");\nconst { generateImage } = require("./cloudflare-workers-ai");\n// ${MARKER}: Character Library portraits use Cloudflare Workers AI.`,
    'Character Library image provider import'
  );

  const artworkPromptStart = '  function buildArtworkPrompt(character, style) {';
  const artworkPromptEnd = '\n  router.get("/status", async (_request, response) => {';
  const compactArtworkPrompt = String.raw`  function buildArtworkPrompt(character, style) {
    const tags = Array.isArray(character.tags) ? character.tags.join(", ") : "";
    return [
      "Create one original fictional character portrait for a story-production library.",
      "Character: " + clean(character.name, 80) + ". Role: " + clean(character.role, 80) + ".",
      "Appearance: " + clean(character.appearance, 650) + ".",
      "Story context: " + clean(character.description, 220) + ".",
      "Expression and posture cues: " + clean(character.personality, 140) + ".",
      "Tags: " + clean(tags, 70) + ".",
      "Art direction: " + style + ".",
      "Show exactly one full-body character, centered and facing mostly toward the viewer in a relaxed neutral pose.",
      "Keep facial identity, hairstyle, skin tone, clothing, proportions and distinctive features coherent.",
      "Use a clean simple studio background and soft cinematic lighting. No text, labels, watermarks, logos, borders, extra people, or UI."
    ].join(" ").slice(0, 2048);
  }
`;
  result = replaceBetween(result, artworkPromptStart, artworkPromptEnd, compactArtworkPrompt, 'Character Library image prompt');

  const start = '  router.post("/characters/:id/artwork", async (request, response) => {';
  const end = '  router.delete("/characters/:id", async (request, response) => {';
  const route = String.raw`  // ${MARKER}: generate a FLUX portrait and persist the returned JPEG bytes in PostgreSQL.
  router.post("/characters/:id/artwork", async (request, response) => {
    try {
      await ready();
      const characterResult = await database.query(
        "SELECT id,name,role,description,appearance,personality,tags FROM storyforge_characters WHERE id=$1",
        [request.params.id]
      );
      if (!characterResult.rowCount) return response.status(404).json({ error: "Save the character before generating artwork." });
      const character = characterResult.rows[0];
      if (!clean(character.name, 100)) return response.status(400).json({ error: "Add a character name before generating artwork." });

      const styleOptions = new Set([
        "Roblox-inspired 3D cinematic",
        "Realistic cinematic character illustration",
        "Anime-inspired character illustration"
      ]);
      const requestedStyle = clean(request.body?.style, 100);
      const style = styleOptions.has(requestedStyle) ? requestedStyle : "Roblox-inspired 3D cinematic";
      const requestKey = String(request.ip || request.socket?.remoteAddress || "unknown") + ":" + request.params.id;
      const now = Date.now();
      const lastRequest = artworkRequests.get(requestKey) || 0;
      if (now - lastRequest < ARTWORK_COOLDOWN_MS) {
        return response.status(429).json({ error: "Please wait a few seconds before generating artwork again." });
      }
      artworkRequests.set(requestKey, now);
      if (artworkRequests.size > 2000) {
        for (const [key, timestamp] of artworkRequests) if (now - timestamp > ARTWORK_COOLDOWN_MS * 3) artworkRequests.delete(key);
      }

      const generated = await generateImage({ prompt: buildArtworkPrompt(character, style) });
      if (!generated.buffer?.length || generated.buffer.length > MAX_ARTWORK_BYTES) {
        const error = new Error("The generated image was empty or larger than the allowed storage size.");
        error.status = 502;
        throw error;
      }
      const saved = await database.query(
        "UPDATE storyforge_characters SET artwork_data=$2,artwork_mime=$3,updated_at=NOW() WHERE id=$1 RETURNING *",
        [request.params.id, generated.buffer, generated.mimeType || "image/jpeg"]
      );
      if (!saved.rowCount) return response.status(404).json({ error: "Character not found." });
      return response.json({ character: publicCharacter(saved.rows[0]), imageModel: generated.model });
    } catch (error) {
      fail(response, error);
    }
  });`;
  return replaceBetween(result, start, end, route, 'Character Library artwork route');
}

function patchContinuityApi(source) {
  if (source.includes(MARKER)) return source;
  let result = replaceOnce(
    source,
    "const { MasterProductionSupervisor } = require('../agents/master-production-supervisor');",
    `const { MasterProductionSupervisor } = require('../agents/master-production-supervisor');\nconst crypto = require('crypto');\nconst { generateText, generateImage } = require('./cloudflare-workers-ai');\n// ${MARKER}: Cloudflare Workers AI backs story planning and shared references.`,
    'continuity API Cloudflare imports'
  );
  result = replaceOnce(
    result,
    '  const chatResponseFormatState = {};',
    `  const chatResponseFormatState = { jsonModeSupported: false };
  plannerModel = process.env.CLOUDFLARE_TEXT_MODEL || '@cf/google/gemma-4-26b-a4b-it';
  imageModel = process.env.CLOUDFLARE_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell';
  let referenceSchemaPromise = null;

  async function ensureReferenceSchema() {
    if (!database || !database.configured) {
      const error = new Error('PostgreSQL is required to store reusable story reference images.');
      error.status = 503;
      throw error;
    }
    if (!referenceSchemaPromise) {
      referenceSchemaPromise = database.query(\`CREATE TABLE IF NOT EXISTS storyforge_reference_images (
        id TEXT PRIMARY KEY, image_data BYTEA NOT NULL, image_mime TEXT NOT NULL DEFAULT 'image/jpeg',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )\`).catch(error => { referenceSchemaPromise = null; throw error; });
    }
    await referenceSchemaPromise;
  }`,
    'Cloudflare model defaults and reference storage schema'
  );

  const referencePromptStart = 'function buildCharacterReferencePrompt(movieBible) {';
  const referencePromptEnd = '\nfunction createContinuityRouter(';
  const compactReferencePrompt = String.raw`function buildCharacterReferencePrompt(movieBible) {
  const characters = Array.isArray(movieBible?.characters) ? movieBible.characters.slice(0, MAX_CHARACTERS) : [];
  const descriptions = characters.map(character => [
    cleanText(character?.name, 'Character', 36),
    'appearance ' + cleanText(character?.appearance, '', 45),
    'hair ' + cleanText(character?.hair, '', 20),
    'outfit ' + cleanText(character?.clothing, '', 35),
    'colors ' + cleanText(character?.clothingColors, '', 15)
  ].filter(Boolean).join('; ')).join(' | ').slice(0, 1320);
  return [
    'Create one clean visual character reference sheet for this animated film. Show every listed character clearly and separately.',
    'Visual style: ' + cleanText(movieBible?.visualStyle, 'cinematic 3D animation', 80) + '.',
    'Story world: ' + cleanText(movieBible?.worldDescription, 'A coherent cinematic story world.', 150) + '.',
    'Character designs: ' + descriptions + '.',
    'Preserve each named character identity, face, hair, outfit and colors. Full-body view, neutral pose, simple background and even lighting. No text, labels, logos, watermarks, extra people or alternate costumes.'
  ].join(' ').slice(0, 2048);
}

`;
  result = replaceBetween(result, referencePromptStart, referencePromptEnd, compactReferencePrompt, 'shared reference prompt');

  const providerStart = '  async function providerRequest(url, body) {';
  const callChatStart = '  async function callChat({ system, user, maxTokens = 3500, temperature = 0.15 } = {}) {';
  const provider = String.raw`  // ${MARKER}: translate the existing chat-completion contract to Cloudflare's native Workers AI API.
  async function providerRequest(_url, body = {}) {
    const content = await generateText({
      model: plannerModel,
      messages: Array.isArray(body.messages) ? body.messages : [],
      maxTokens: body.max_tokens || body.max_completion_tokens || 5000,
      temperature: body.temperature ?? 0.15
    });
    return { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] };
  }

`;
  result = replaceBetween(result, providerStart, callChatStart, provider, 'continuity text provider request');

  const oldError = "return res.status(502).json({ error: `Supervised story planning failed: ${error.message}` });";
  result = replaceOnce(
    result,
    oldError,
    "return res.status(error.status || 502).json({ error: `Supervised story planning failed: ${error.message}` });",
    'planning error status handling'
  );

  const referenceStart = "  router.post('/reference', async (req, res) => {";
  const returnRouter = '  return router;';
  const referenceRoutes = String.raw`  // ${MARKER}: store generated reference sheets in PostgreSQL so video workers can fetch them.
  router.post('/reference', async (req, res) => {
    const bible = req.body?.movieBible;
    if (!bible || typeof bible !== 'object' || !Array.isArray(bible.characters) || !bible.characters.length) {
      return res.status(400).json({ error: 'A movie bible with at least one character is required.' });
    }
    if (bible.characters.length > MAX_CHARACTERS) return res.status(400).json({ error: 'A maximum of ' + MAX_CHARACTERS + ' characters is supported in one reference sheet.' });
    try {
      await ensureReferenceSchema();
      const prompt = buildCharacterReferencePrompt(bible);
      const generated = await generateImage({ prompt, model: imageModel });
      const referenceId = 'ref_' + crypto.randomUUID();
      await database.query(
        'INSERT INTO storyforge_reference_images(id,image_data,image_mime) VALUES($1,$2,$3)',
        [referenceId, generated.buffer, generated.mimeType || 'image/jpeg']
      );
      const configuredOrigin = String(process.env.STORYFORGE_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/$/, '');
      const requestHost = String(req.get?.('host') || req.headers?.host || '').trim();
      const requestProto = String(req.headers?.['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
      const origin = configuredOrigin || (requestHost ? requestProto + '://' + requestHost : '');
      let parsedOrigin;
      try { parsedOrigin = new URL(origin); } catch { parsedOrigin = null; }
      if (!parsedOrigin || !['https:', 'http:'].includes(parsedOrigin.protocol)) {
        const error = new Error('Set STORYFORGE_PUBLIC_URL or confirm Render provides RENDER_EXTERNAL_URL so generated reference images can be shared with the video provider.');
        error.status = 503;
        throw error;
      }
      const imageUrl = parsedOrigin.origin + '/api/continuity/reference/' + encodeURIComponent(referenceId);
      return res.json({ ok: true, imageUrl, imageModel });
    } catch (error) {
      console.error('[StoryForge continuity] Cloudflare character reference generation failed:', error.message);
      return res.status(error.status || 502).json({ error: 'Character reference generation failed: ' + error.message });
    }
  });

  router.get('/reference/:id', async (req, res) => {
    try {
      await ensureReferenceSchema();
      const result = await database.query(
        'SELECT image_data,image_mime FROM storyforge_reference_images WHERE id=$1',
        [req.params.id]
      );
      if (!result.rowCount) return res.status(404).json({ error: 'Reference image not found.' });
      res.set('Cache-Control', 'private, max-age=300');
      return res.type(result.rows[0].image_mime || 'image/jpeg').send(result.rows[0].image_data);
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message || 'Could not load the reference image.' });
    }
  });

`;
  result = replaceBetween(result, referenceStart, returnRouter, referenceRoutes, 'shared reference image routes');
  return result;
}

function patchBrainEngine(source) {
  if (source.includes(MARKER)) return source;
  const old = `    const shouldUsePolo = poloBrain && poloBrain.configured &&\n      (strictPoloMode || (!explicitBrainMode && !['agnes', 'legacy'].includes(providerMode)));`;
  const replacement = `    // ${MARKER}: Cloudflare Workers AI is the default free-first planner; POLO remains an explicit opt-in.\n    const shouldUsePolo = poloBrain && poloBrain.configured && strictPoloMode;`;
  return replaceOnce(source, old, replacement, 'default planner selection');
}


function patchBrainInstaller(source) {
  if (source.includes(MARKER)) return source;
  let result = replaceOnce(
    source,
    "pkg.scripts.start = 'node apply-storyforge-brain-engine-v3.js && node server.js';",
    "pkg.scripts.start = 'node apply-storyforge-brain-engine-v3.js && node apply-storyforge-cloudflare-ai-v1.js && node server.js';",
    'Dual-Brain startup script persistence'
  );
  result = replaceOnce(
    result,
    "pkg.scripts.test = 'node apply-storyforge-brain-engine-v3.js && node --test';",
    "pkg.scripts.test = 'node apply-storyforge-brain-engine-v3.js && node apply-storyforge-cloudflare-ai-v1.js && node --test';",
    'Dual-Brain test script persistence'
  );
  return result.replace(
    "const MARKER = 'STORYFORGE_DUAL_BRAIN_ENGINE_V3';",
    "const MARKER = 'STORYFORGE_DUAL_BRAIN_ENGINE_V3';\n// " + MARKER + ": keep Cloudflare AI installer in future npm lifecycle scripts."
  );
}

function patchPackageJson(source) {
  const pkg = JSON.parse(source);
  pkg.scripts = pkg.scripts || {};
  pkg.scripts.start = 'node apply-storyforge-brain-engine-v3.js && node apply-storyforge-cloudflare-ai-v1.js && node server.js';
  pkg.scripts.test = 'node apply-storyforge-brain-engine-v3.js && node apply-storyforge-cloudflare-ai-v1.js && node --test';
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function atomicWrite(file, content) {
  const temporary = `${file}.${MARKER}.tmp`;
  fs.writeFileSync(temporary, content, 'utf8');
  fs.renameSync(temporary, file);
}

function applyCloudflareAiPatches(root = ROOT) {
  const targets = [
    ['core/library-router.js', patchLibraryRouter],
    ['core/storyforge-continuity-api.js', patchContinuityApi],
    ['core/storyforge-brain-engine.js', patchBrainEngine],
    ['apply-storyforge-brain-engine-v3.js', patchBrainInstaller],
    ['package.json', patchPackageJson]
  ];
  const staged = [];
  for (const [relative, transform] of targets) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file)) throw new Error(`Required StoryForge file is missing: ${relative}. No files were changed.`);
    const before = fs.readFileSync(file, 'utf8');
    const after = transform(before);
    if (relative.endsWith('.js')) new vm.Script(after, { filename: relative });
    if (relative.endsWith('.json')) JSON.parse(after);
    staged.push({ file, before, after, relative });
  }
  for (const item of staged) {
    if (item.before !== item.after) atomicWrite(item.file, item.after);
  }
  return staged.filter(item => item.before !== item.after).map(item => item.relative);
}

if (require.main === module) {
  try {
    const changed = applyCloudflareAiPatches();
    console.log(changed.length
      ? `[StoryForge] Cloudflare Workers AI installed in: ${changed.join(', ')}`
      : '[StoryForge] Cloudflare Workers AI integration is already installed.');
  } catch (error) {
    console.error(`[StoryForge] Cloudflare AI installation stopped safely: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  MARKER,
  patchLibraryRouter,
  patchContinuityApi,
  patchBrainEngine,
  patchBrainInstaller,
  patchPackageJson,
  applyCloudflareAiPatches
};
