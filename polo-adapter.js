'use strict';

/**
 * StoryForge -> POLO v1.0.0 adapter.
 *
 * POLO stays server-side. The browser never receives POLO_URL or credentials.
 * If POLO_URL is not configured, StoryForge keeps its deterministic local
 * planner as a safe development fallback.
 *
 * POLO v1.0.0 contract:
 *   POST /api/v1/plan
 *   Body: PlanRequest
 *   Response: { ok, plan, polo }
 */

const { splitStoryIntoScenes } = require('./storyforge-local-planner');

const POLO_URL = String(process.env.POLO_URL || '').trim().replace(/\/$/, '');
const POLO_API_KEY = String(process.env.POLO_API_KEY || '').trim();
const POLO_TIMEOUT_MS = Math.max(1000, Number(process.env.POLO_TIMEOUT_MS) || 30000);

function poloConfigured() {
  return Boolean(POLO_URL);
}

function buildFallbackPlan(input) {
  const story = String(input.story || '').trim();
  const scenes = splitStoryIntoScenes(story);
  return {
    schema: 'storyforge.polo.scene-plan.v1',
    source: 'storyforge-local-fallback',
    aiConnected: false,
    story: {
      idea: story,
      genres: Array.isArray(input.genres) ? input.genres : [],
      visualStyle: String(input.visualStyle || 'Roblox Cinematic'),
      characterMode: String(input.characterMode || 'automatic'),
      duration: Number(input.duration) || 8,
      audio: input.audio && typeof input.audio === 'object' ? input.audio : {}
    },
    scenes: scenes.map((scene, index) => ({
      id: scene.id || `scene-${index + 1}`,
      order: index + 1,
      description: scene.description || scene.text || String(scene),
      productionPrompt: scene.productionPrompt || scene.prompt || scene.description || scene.text || String(scene)
    }))
  };
}

function buildPoloPrompt(input) {
  const story = String(input.story || '').trim();
  const genres = Array.isArray(input.genres) ? input.genres.filter(Boolean) : [];
  const visualStyle = String(input.visualStyle || 'Roblox-inspired 3D animation').trim();
  const genreLine = genres.length ? `Genres: ${genres.join(', ')}.\n` : '';
  return [
    story,
    genreLine,
    `Visual style: ${visualStyle}.`,
    'Create a coherent sequential story plan for StoryForge video production.',
    'Preserve character identity, world continuity, props, camera language and visual consistency across scenes.'
  ].filter(Boolean).join('\n');
}

function normalizePoloScene(scene, index, input) {
  const number = Number(scene?.scene_number ?? scene?.number ?? index + 1) || index + 1;
  const description = [
    scene?.action,
    scene?.location ? `Location: ${scene.location}.` : '',
    scene?.continuity_notes || ''
  ].filter(Boolean).join(' ').trim();

  const productionPrompt = [
    scene?.visual_prompt,
    scene?.environment_details,
    scene?.lighting ? `Lighting: ${scene.lighting}.` : '',
    scene?.camera_movement ? `Camera: ${scene.camera_movement}.` : '',
    scene?.action ? `Action: ${scene.action}` : ''
  ].filter(Boolean).join(' ').trim();

  return {
    id: `scene-${number}`,
    order: number,
    duration: Number(scene?.duration_seconds) || Number(input.duration) || 8,
    description: description || productionPrompt || `Scene ${number}`,
    productionPrompt: productionPrompt || description || `Scene ${number}`,
    location: scene?.location || '',
    camera: scene?.camera_movement || '',
    characterIds: Array.isArray(scene?.character_ids) ? scene.character_ids : [],
    continuityNotes: scene?.continuity_notes || '',
    raw: scene
  };
}

function normalizePlan(data, input) {
  if (!data || typeof data !== 'object') {
    throw new Error('POLO returned an invalid response.');
  }

  const poloPlan = data.plan && typeof data.plan === 'object' ? data.plan : data;
  const sourceScenes = Array.isArray(poloPlan.scenes) ? poloPlan.scenes : [];
  if (!sourceScenes.length) {
    throw new Error('POLO returned a plan without scenes.');
  }

  const scenes = sourceScenes.map((scene, index) => normalizePoloScene(scene, index, input));
  return {
    schema: 'storyforge.polo.scene-plan.v1',
    source: 'polo-v1.0.0',
    aiConnected: true,
    polo: data.polo || {},
    story: {
      idea: String(input.story || '').trim(),
      genres: Array.isArray(input.genres) ? input.genres : [],
      visualStyle: String(input.visualStyle || 'Roblox Cinematic'),
      characterMode: String(input.characterMode || 'automatic'),
      duration: Number(input.duration) || 8,
      audio: input.audio && typeof input.audio === 'object' ? input.audio : {}
    },
    plan: poloPlan,
    scenes
  };
}

async function requestPolo(input) {
  if (!poloConfigured()) return buildFallbackPlan(input);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POLO_TIMEOUT_MS);

  try {
    const projectId = String(input.projectId || 'storyforge').trim() || 'storyforge';
    const sceneCount = Math.max(1, Math.min(40, Number(input.sceneCount) || 5));
    const secondsPerScene = Math.max(1, Math.min(120, Number(input.duration) || 8));
    const visualStyle = String(input.visualStyle || 'Roblox-inspired 3D animation').trim();

    const response = await fetch(`${POLO_URL}/api/v1/plan`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(POLO_API_KEY ? { Authorization: `Bearer ${POLO_API_KEY}` } : {})
      },
      body: JSON.stringify({
        project_id: projectId,
        prompt: buildPoloPrompt(input),
        scene_count: sceneCount,
        seconds_per_scene: secondsPerScene,
        visual_style: visualStyle,
        aspect_ratio: String(input.aspectRatio || '16:9'),
        negative_prompt: String(input.negativePrompt || ''),
        seed: Number.isInteger(input.seed) ? input.seed : 0
      })
    });

    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = null; }

    if (!response.ok) {
      const detail = data?.detail;
      const message = data?.error || data?.message || (typeof detail === 'string' ? detail : '') || raw.slice(0, 500) || `HTTP ${response.status}`;
      throw new Error(`POLO v1.0.0 request failed: ${message}`);
    }

    return normalizePlan(data, input);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  poloConfigured,
  requestPolo,
  buildFallbackPlan,
  buildPoloPrompt,
  normalizePlan
};
