'use strict';

const { MasterProductionSupervisor } = require('../agents/master-production-supervisor');
const { createUniversalArtDirector } = require('../agents/universal-art-director');

const MAX_STORY_SCENES = 10;
const MAX_CHARACTERS = 8;
const MAX_REFERENCE_IMAGES = 5;

function cleanText(value, fallback = '', max = 1600) {
  if (typeof value !== 'string') return fallback;
  return value.trim().slice(0, max) || fallback;
}

function normalizeSceneCount(value) {
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || count > MAX_STORY_SCENES) {
    throw new RangeError(`Scene count must be a whole number from 1 to ${MAX_STORY_SCENES}.`);
  }
  return count;
}

function extractModelText(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value.map(part => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (part.content !== undefined) return extractModelText(part.content);
      if (typeof part.output_text === 'string') return part.output_text;
      return '';
    }).filter(Boolean).join('\n').trim();
  }
  if (value && typeof value === 'object') {
    if (value.choices?.[0]?.message?.content !== undefined) return extractModelText(value.choices[0].message.content);
    if (value.message?.content !== undefined) return extractModelText(value.message.content);
    if (value.content !== undefined) return extractModelText(value.content);
    if (value.text !== undefined) return extractModelText(value.text);
    if (typeof value.output_text === 'string') return value.output_text.trim();
  }
  return '';
}

function parseModelJson(content) {
  if (content && typeof content === 'object' && !Array.isArray(content) &&
      content.content === undefined && content.text === undefined &&
      content.output_text === undefined && content.choices === undefined &&
      content.message === undefined) return content;

  let text = extractModelText(content).trim();
  text = text.replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/, '').trim();
  let parseError;
  try { return JSON.parse(text); } catch (error) { parseError = error; }

  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(text.slice(first, last + 1)); }
    catch (error) { parseError = error; }
  }

  const detail = parseError?.message ? String(parseError.message).slice(0, 180) : 'empty or unsupported model response';
  throw new Error('The planning model did not return valid JSON (' + detail + '). Please retry the story plan.');
}

function isJsonModeUnsupportedError(error) {
  const status = Number(error?.status);
  if (![400, 404, 422].includes(status)) return false;
  const message = String(error?.message || error || '').toLowerCase();
  const mentionsJsonMode = /response[_ ]format|json[_ ]object|json mode|structured output/.test(message);
  const rejectsJsonMode = /unsupported|not supported|unrecognized|unknown|invalid|does not support|not allowed|unexpected/.test(message);
  return mentionsJsonMode && rejectsJsonMode;
}

async function requestChatCompletion(providerRequest, url, body, state = {}) {
  if (typeof providerRequest !== 'function') throw new TypeError('A provider request function is required.');
  if (state.jsonModeSupported === false) return providerRequest(url, body);

  try {
    const result = await providerRequest(url, {
      ...body,
      response_format: { type: 'json_object' }
    });
    state.jsonModeSupported = true;
    return result;
  } catch (error) {
    if (!isJsonModeUnsupportedError(error)) throw error;
    state.jsonModeSupported = false;
    console.warn('[StoryForge planning] Provider rejected JSON response mode; using the strict-prompt fallback.');
    return providerRequest(url, body);
  }
}

function normalizePlan(raw, sceneCount, visualStyle = 'Cinematic 3D') {
  const requested = normalizeSceneCount(sceneCount);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('A story plan object is required.');
  const bible = raw.movieBible && typeof raw.movieBible === 'object' ? raw.movieBible : {};
  const rawCharacters = Array.isArray(bible.characters) ? bible.characters : [];
  if (rawCharacters.length > MAX_CHARACTERS) throw new RangeError(`A movie may contain up to ${MAX_CHARACTERS} named characters in this release.`);

  const characters = rawCharacters.map((character, index) => ({
    id: cleanText(character?.id, `character_${index + 1}`, 80).replace(/[^a-zA-Z0-9_-]/g, '_'),
    name: cleanText(character?.name, `Character ${index + 1}`, 100),
    role: cleanText(character?.role, 'Story character', 180),
    appearance: cleanText(character?.appearance, 'Appearance defined by the original character reference.', 1200),
    face: cleanText(character?.face, 'Keep the same facial identity in every scene.', 500),
    hair: cleanText(character?.hair, 'Keep the same hairstyle and hair color.', 500),
    clothing: cleanText(character?.clothing, 'Keep the same outfit in every scene unless a change is explicitly listed.', 700),
    clothingColors: cleanText(character?.clothingColors, 'Preserve the exact original clothing colors.', 300),
    accessories: cleanText(character?.accessories, 'Keep accessories consistent.', 500),
    continuityRules: Array.isArray(character?.continuityRules)
      ? character.continuityRules.map(item => cleanText(item, '', 300)).filter(Boolean).slice(0, 8)
      : []
  }));

  const rawLocations = Array.isArray(bible.locations) ? bible.locations.slice(0, 12) : [];
  const locations = rawLocations.map((location, index) => ({
    id: cleanText(location?.id, `location_${index + 1}`, 80).replace(/[^a-zA-Z0-9_-]/g, '_'),
    name: cleanText(location?.name, `Location ${index + 1}`, 100),
    description: cleanText(location?.description, 'A location in the established story world.', 700),
    visualRules: cleanText(location?.visualRules, 'Preserve the established architecture, colors, layout, and geography.', 500)
  }));
  const rawProps = Array.isArray(bible.props) ? bible.props.slice(0, 20) : [];
  const props = rawProps.map((prop, index) => ({
    id: cleanText(prop?.id, `prop_${index + 1}`, 80).replace(/[^a-zA-Z0-9_-]/g, '_'),
    name: cleanText(prop?.name, `Prop ${index + 1}`, 100),
    description: cleanText(prop?.description, 'A recurring story prop.', 500),
    visualRules: cleanText(prop?.visualRules, 'Keep the same shape, color, scale, and details whenever it returns.', 350)
  }));
  const validLocationIds = new Set(locations.map(location => location.id));
  const validPropIds = new Set(props.map(prop => prop.id));
  const rawScenes = Array.isArray(raw.scenes) ? raw.scenes : [];
  if (rawScenes.length !== requested) {
    throw new Error(`The planner returned ${rawScenes.length} scenes, but ${requested} were requested. Please retry.`);
  }
  const validIds = new Set(characters.map(character => character.id));
  const scenes = rawScenes.map((scene, index) => {
    const number = index + 1;
    const characterIds = Array.isArray(scene?.characterIds)
      ? scene.characterIds.map(value => cleanText(value, '', 80)).filter(value => validIds.has(value))
      : [];
    return {
      number,
      title: cleanText(scene?.title, `Scene ${number}`, 120),
      setting: cleanText(scene?.setting, 'Continue in the established story world.', 500),
      action: cleanText(scene?.action, 'Continue the next story beat naturally.', 1000),
      camera: cleanText(scene?.camera, 'Cinematic medium shot with clear subject movement.', 350),
      emotionalTone: cleanText(scene?.emotionalTone, 'Match the story beat.', 180),
      characterIds,
      locationId: validLocationIds.has(cleanText(scene?.locationId, '', 80)) ? cleanText(scene.locationId, '', 80) : '',
      propIds: Array.isArray(scene?.propIds) ? scene.propIds.map(value => cleanText(value, '', 80)).filter(value => validPropIds.has(value)).slice(0, 12) : [],
      continuityFromPrevious: cleanText(scene?.continuityFromPrevious, number === 1 ? 'Opening scene.' : 'Continue directly from the preceding scene.', 500),
      explicitChanges: Array.isArray(scene?.explicitChanges)
        ? scene.explicitChanges.map(item => cleanText(item, '', 350)).filter(Boolean).slice(0, 8)
        : [],
      characterChanges: Array.isArray(scene?.characterChanges)
        ? scene.characterChanges.filter(change => validIds.has(cleanText(change?.characterId, '', 80))).slice(0, 8).map(change => ({
            characterId: cleanText(change.characterId, '', 80),
            reason: cleanText(change.reason, 'Explicit story-driven change.', 250),
            resultingAppearance: cleanText(change.resultingAppearance, '', 700),
            resultingClothing: cleanText(change.resultingClothing, '', 500),
            resultingClothingColors: cleanText(change.resultingClothingColors, '', 250),
            resultingHair: cleanText(change.resultingHair, '', 250),
            resultingAccessories: cleanText(change.resultingAccessories, '', 250)
          }))
        : [],
      endingFrameGoal: cleanText(scene?.endingFrameGoal, 'End on a clear moment that leads naturally into the next scene.', 500)
    };
  });

  return {
    movieBible: {
      title: cleanText(bible.title, 'Untitled Story', 120),
      worldDescription: cleanText(bible.worldDescription, 'A single coherent story world.', 1400),
      visualStyle: cleanText(bible.visualStyle, visualStyle, 160),
      colorPalette: cleanText(bible.colorPalette, 'Maintain one consistent cinematic color palette.', 400),
      globalContinuityRules: Array.isArray(bible.globalContinuityRules)
        ? bible.globalContinuityRules.map(item => cleanText(item, '', 350)).filter(Boolean).slice(0, 12)
        : [],
      characters,
      locations,
      props
    },
    scenes
  };
}

function buildCharacterReferencePrompt(movieBible) {
  const characters = Array.isArray(movieBible?.characters) ? movieBible.characters : [];
  const descriptions = characters.map(character =>
    `${character.name} (${character.role}): ${character.appearance.slice(0, 420)} Face: ${character.face.slice(0, 180)} Hair: ${character.hair.slice(0, 180)} Clothing: ${character.clothing.slice(0, 260)} Clothing colors: ${character.clothingColors.slice(0, 140)} Accessories: ${character.accessories.slice(0, 160)}`
  ).join('\n');
  return [
    'Create one clean, high-quality visual character reference sheet for a single animated film. This image will be reused as a visual identity reference in every scene of the same movie.',
    `Visual style: ${cleanText(movieBible?.visualStyle, 'cinematic 3D animation', 160)}.`,
    `Story world: ${cleanText(movieBible?.worldDescription, 'A coherent cinematic story world.', 900)}.`,
    `Character designs:\n${descriptions}`,
    'Show every listed character clearly, with full-body visibility, distinct silhouettes, consistent facial identity, exact hairstyle, exact outfit and exact clothing colors. Keep each character visually separate and easy to identify. Use a simple uncluttered neutral background and even reference lighting. No text, labels, speech bubbles, logos, watermarks, collage panels, costume variations, alternate forms, or extra characters. Do not invent additional people.'
  ].join('\n\n');
}


async function generateAgnesImage({ baseUrl, apiKey, imageModel = 'agnes-image-2.5-flash', prompt, aspectRatio = '1:1' } = {}) {
  const base = String(baseUrl || 'https://apihub.agnes-ai.com').replace(/\/$/, '');
  const universalArtDirector = createUniversalArtDirector({ baseUrl: base, apiKey, model: process.env.AGNES_ART_DIRECTOR_MODEL || plannerModel });
  const universalArtDirector = createUniversalArtDirector({ baseUrl: base, apiKey, model: process.env.AGNES_ART_DIRECTOR_MODEL || plannerModel });
  if (!apiKey || !String(apiKey).trim()) throw Object.assign(new Error('Agnes Image is not configured. Add AGNES_API_KEY in the StoryForge service environment.'), { status: 503 });
  const response = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: imageModel, prompt: String(prompt || '').trim(), size: '2K', extra_body: { ratio: aspectRatio, response_format: 'url' } }),
    signal: AbortSignal.timeout(120000)
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { data = { raw }; }
  if (!response.ok) {
    const message = data?.error?.message || data?.message || data?.error || raw.slice(0, 500);
    throw Object.assign(new Error(`Agnes Image ${response.status}: ${message}`), { status: response.status });
  }
  const imageUrl = data?.data?.[0]?.url || data?.images?.[0]?.url || data?.url;
  let parsed;
  try { parsed = new URL(String(imageUrl)); } catch { parsed = null; }
  if (!parsed || !['https:', 'http:'].includes(parsed.protocol)) throw Object.assign(new Error('Agnes Image did not return a usable HTTP(S) image URL.'), { status: 502 });
  return parsed.href;
}

function createContinuityRouter({ express, baseUrl, apiKey, plannerModel = 'agnes-2.5-flash', imageModel = 'agnes-image-2.5-flash' } = {}) {
  if (!express || typeof express.Router !== 'function') throw new TypeError('Express is required to create the continuity router.');
  const router = express.Router();
  const chatResponseFormatState = {};
  const base = String(baseUrl || 'https://apihub.agnes-ai.com').replace(/\/$/, '');

  const universalArtDirector = createUniversalArtDirector({ baseUrl: base, apiKey, model: process.env.AGNES_ART_DIRECTOR_MODEL || plannerModel });

  async function providerRequest(url, body) {
    if (!apiKey || !String(apiKey).trim()) throw new Error('Agnes API is not configured.');
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = { raw }; }
    if (!response.ok) {
      const message = data?.error?.message || data?.message || data?.error || raw.slice(0, 500);
      const error = new Error(`Agnes ${response.status}: ${message}`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async function callChat({ system, user, maxTokens = 3500, temperature = 0.15 } = {}) {
    const data = await requestChatCompletion(providerRequest, `${base}/v1/chat/completions`, {
      model: plannerModel,
      temperature,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: String(system || '') },
        { role: 'user', content: String(user || '') }
      ]
    }, chatResponseFormatState);
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (choice?.finish_reason === 'length') {
      const error = new Error(`Agnes response was truncated at max_tokens=${maxTokens} for model ${plannerModel}; the planner must retry with a complete JSON response.`);
      error.code = 'STORYFORGE_JSON_OUTPUT_TRUNCATED';
      error.brainStage = 'parse';
      throw error;
    }
    if (Array.isArray(content)) {
      console.info(`[StoryForge planning] Agnes returned ${content.length} structured content block(s); normalizing before JSON parsing.`);
    }
    if (!content) throw new Error('Agnes returned an empty response for a production agent.');
    return content;
  }

  const productionSupervisor = new MasterProductionSupervisor({
    callChat,
    parseJson: parseModelJson,
    normalizePlan,
    model: plannerModel,
    sceneConcurrency: 3
  });

  router.post('/plan', async (req, res) => {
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
    const duration = [4, 8, 12].includes(Number(req.body?.duration)) ? Number(req.body.duration) : 8;
    const continuityLock = req.body?.continuityLock !== false;
    const audio = req.body?.audio && typeof req.body.audio === 'object' ? req.body.audio : {};

    try {
      const production = await productionSupervisor.run({
        storyIdea,
        sceneCount,
        genres,
        visualStyle,
        characterMode,
        seconds: duration,
        continuityLock,
        audio
      });
      return res.json({
        ok: true,
        plannerModel,
        supervisorModel: plannerModel,
        ...production
      });
    } catch (error) {
      console.error('[StoryForge continuity] Supervised production planning failed:', error.message);
      return res.status(502).json({ error: `Supervised story planning failed: ${error.message}` });
    }
  });

  router.post('/reference', async (req, res) => {
    const bible = req.body?.movieBible;
    if (!bible || typeof bible !== 'object' || !Array.isArray(bible.characters) || !bible.characters.length) {
      return res.status(400).json({ error: 'A movie bible with at least one character is required.' });
    }
    if (bible.characters.length > MAX_CHARACTERS) return res.status(400).json({ error: `A maximum of ${MAX_CHARACTERS} characters is supported in one reference sheet.` });
    try {
      const basePrompt = buildCharacterReferencePrompt(bible);
      const direction = await universalArtDirector.direct({ style: bible.visualStyle || 'Cinematic 3D', purpose: 'multi-character visual reference sheet for video continuity', brief: basePrompt });
      const prompt = direction.prompt;
      const data = await providerRequest(`${base}/v1/images/generations`, {
        model: imageModel,
        prompt,
        size: '2K',
        extra_body: { ratio: '3:2', response_format: 'url' }
      });
      const imageUrl = data?.data?.[0]?.url || data?.images?.[0]?.url || data?.url;
      let parsedUrl;
      try { parsedUrl = new URL(String(imageUrl)); } catch { parsedUrl = null; }
      if (!parsedUrl || !['https:', 'http:'].includes(parsedUrl.protocol)) {
        throw new Error('Agnes did not return a usable HTTP(S) character-reference image URL.');
      }
      return res.json({ ok: true, imageUrl: parsedUrl.href, imageModel, artDirector: direction.model });
    } catch (error) {
      console.error('[StoryForge continuity] Character reference generation failed:', error.message);
      return res.status(502).json({ error: `Character reference generation failed: ${error.message}` });
    }
  });

  router.post('/generate', async (req, res) => {
    const prompt = cleanText(req.body?.prompt, '', 5000);
    if (!prompt) return res.status(400).json({ error: 'Enter a prompt describing the image you want to create.' });
    const aspectRatio = ['1:1', '16:9', '9:16', '4:3', '3:2'].includes(req.body?.aspectRatio) ? req.body.aspectRatio : '1:1';
    const style = cleanText(req.body?.style, 'Cinematic illustration', 120);
    const styleDirections = {
      'Roblox-inspired 3D': [
        'ROBLOX GAME ART STYLE — this style requirement is mandatory and overrides any conflicting wording in the user prompt.',
        'Render as a recognizable Roblox game screenshot or Roblox game promotional artwork: unmistakably blocky Roblox avatar characters with simple geometric head, torso, arms and legs; toy-like proportions; smooth simple surfaces; expressive but simplified faces; chunky Roblox accessories; simplified game-world environment.',
        'Use the visual language of an actual Roblox experience, not a realistic photograph and not a generic high-end 3D render. Keep materials and lighting game-like and stylized, with clean shapes and readable colors.',
        'Avoid photorealism, realistic human anatomy, realistic skin texture, pores, detailed hair strands, lifelike faces, cinematic CGI, hyperrealistic rendering, ray tracing, realistic product visualization, and non-Roblox humanoid character designs.'
      ].join(' '),
      'Anime-inspired': 'Use clearly illustrated anime artwork with drawn linework, stylized features and cel-shaded coloring. Avoid photorealism.',
      'Photorealistic': 'Create a photorealistic image with natural materials, lighting and realistic detail.',
      'Digital painting': 'Use a visibly hand-painted digital illustration style with painterly brushwork.',
      'Watercolour': 'Use traditional watercolor washes, soft pigment edges and paper texture.',
      'Comic book': 'Use bold comic-book linework, graphic shadows and illustrated color blocking.',
      'Pixel art': 'Use crisp, deliberate pixel-art shapes and a limited pixel palette.',
      'Fantasy concept art': 'Use imaginative illustrated fantasy concept art, not a photograph.',
      'Minimalist graphic design': 'Use a clean, minimal graphic-design composition with simple shapes.'
    };
    const direction = styleDirections[style] || 'Use a clearly illustrated, non-photographic visual style.';
    const basePrompt = [
      prompt,
      '',
      'MANDATORY ART STYLE: ' + style + '.',
      direction,
      'Create one polished standalone image. Do not add captions, watermarks, logos, borders, or interface elements unless explicitly requested in the prompt.'
    ].join('\n\n');
    try {
      const artDirection = await universalArtDirector.direct({ style, purpose: 'standalone Image Studio generation', brief: basePrompt });
      const imageUrl = await generateAgnesImage({ baseUrl: base, apiKey, imageModel, prompt: artDirection.prompt, aspectRatio });
      return res.json({ ok: true, imageUrl, imageModel, aspectRatio, artDirector: artDirection.model });
    } catch (error) {
      console.error('[StoryForge Image Studio] Generation failed:', error.message);
      return res.status(error.status === 429 ? 429 : error.status === 503 ? 503 : 502).json({ error: `Image generation failed: ${error.message}` });
    }
  });

  return router;
}

module.exports = {
  MAX_STORY_SCENES,
  MAX_CHARACTERS,
  MAX_REFERENCE_IMAGES,
  normalizeSceneCount,
  parseModelJson,
  requestChatCompletion,
  normalizePlan,
  buildCharacterReferencePrompt,
  generateAgnesImage,
  createContinuityRouter
};
