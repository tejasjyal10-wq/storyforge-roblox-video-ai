'use strict';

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

function parseModelJson(content) {
  if (content && typeof content === 'object' && !Array.isArray(content)) return content;
  let text = String(content || '').trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try { return JSON.parse(text); } catch {}
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(text.slice(first, last + 1)); } catch {}
  }
  throw new Error('The planning model did not return valid JSON. Please retry the story plan.');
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
      characters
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

function createContinuityRouter({ express, baseUrl, apiKey, plannerModel = 'agnes-2.5-flash', imageModel = 'agnes-image-2.5-flash' } = {}) {
  if (!express || typeof express.Router !== 'function') throw new TypeError('Express is required to create the continuity router.');
  const router = express.Router();
  const base = String(baseUrl || 'https://apihub.agnes-ai.com').replace(/\/$/, '');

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
    const system = [
      'You are StoryForge Movie Planner. Plan one coherent short film before any video clips are generated.',
      'Return ONLY valid JSON. Do not use markdown fences or add commentary.',
      'Create a stable movie bible and exactly the requested number of scenes.',
      'Characters belong to the movie, not to individual scenes. Give every recurring character a stable ID and detailed immutable appearance: face, hair, clothing, exact clothing colors, accessories, proportions, and distinguishing features.',
      'Never change a recurring character design or outfit between scenes unless that specific scene explicitly requires a story-driven change. New characters must be introduced intentionally and assigned a stable ID.',
      'Every scene must logically follow the previous scene. Keep one visual style, color palette, geography, and world design. Avoid time jumps or outfit changes unless explicitly described.',
      'Do not create filler scenes. Divide the supplied story into exactly the requested number of meaningful beats. If the story is short, expand pacing and camera/action beats without inventing a conflicting plot.',
      'JSON schema: {"movieBible":{"title":"string","worldDescription":"string","visualStyle":"string","colorPalette":"string","globalContinuityRules":["string"],"characters":[{"id":"character_1","name":"string","role":"string","appearance":"string","face":"string","hair":"string","clothing":"string","clothingColors":"string","accessories":"string","continuityRules":["string"]}]},"scenes":[{"number":1,"title":"string","setting":"string","action":"string","camera":"string","emotionalTone":"string","characterIds":["character_1"],"continuityFromPrevious":"string","explicitChanges":[],"characterChanges":[{"characterId":"character_1","reason":"string","resultingAppearance":"string","resultingClothing":"string","resultingClothingColors":"string","resultingHair":"string","resultingAccessories":"string"}],"endingFrameGoal":"string"}]}'
    ].join('\n');
    const user = `Story idea:\n${storyIdea}\n\nGenres: ${genres}\nVisual style: ${visualStyle}\nCharacter mode: ${characterMode}. If saved character descriptions are not included in this request, create a suitable cast for the story instead of pretending to load a saved character.\nNumber of scenes: exactly ${sceneCount}.\n\nCreate the movie bible first, then exactly ${sceneCount} ordered scene descriptions. Keep character IDs stable across all scenes.`;

    try {
      const data = await providerRequest(`${base}/v1/chat/completions`, {
        model: plannerModel,
        temperature: 0.15,
        max_tokens: 6000,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
      });
      const content = data?.choices?.[0]?.message?.content;
      const parsed = parseModelJson(content);
      const plan = normalizePlan(parsed, sceneCount, visualStyle);
      return res.json({ ok: true, plannerModel, ...plan });
    } catch (error) {
      console.error('[StoryForge continuity] Story planning failed:', error.message);
      return res.status(502).json({ error: `Story planning failed: ${error.message}` });
    }
  });

  router.post('/reference', async (req, res) => {
    const bible = req.body?.movieBible;
    if (!bible || typeof bible !== 'object' || !Array.isArray(bible.characters) || !bible.characters.length) {
      return res.status(400).json({ error: 'A movie bible with at least one character is required.' });
    }
    if (bible.characters.length > MAX_CHARACTERS) return res.status(400).json({ error: `A maximum of ${MAX_CHARACTERS} characters is supported in one reference sheet.` });
    try {
      const prompt = buildCharacterReferencePrompt(bible);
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
      return res.json({ ok: true, imageUrl: parsedUrl.href, imageModel });
    } catch (error) {
      console.error('[StoryForge continuity] Character reference generation failed:', error.message);
      return res.status(502).json({ error: `Character reference generation failed: ${error.message}` });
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
  normalizePlan,
  buildCharacterReferencePrompt,
  createContinuityRouter
};
