'use strict';

/**
 * StoryForge -> POLO adapter.
 *
 * POLO stays server-side. The browser never receives POLO_URL or credentials.
 * If POLO_URL is not configured, the adapter can use StoryForge's existing
 * local planner as a safe development fallback.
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

function normalizePlan(data, input) {
  if (!data || typeof data !== 'object') {
    throw new Error('POLO returned an invalid response.');
  }

  const scenes = Array.isArray(data.scenes) ? data.scenes : [];
  return {
    ...data,
    schema: data.schema || 'storyforge.polo.scene-plan.v1',
    source: data.source || 'polo',
    aiConnected: data.aiConnected !== false,
    story: data.story || {
      idea: String(input.story || '').trim(),
      genres: Array.isArray(input.genres) ? input.genres : [],
      visualStyle: String(input.visualStyle || 'Roblox Cinematic'),
      characterMode: String(input.characterMode || 'automatic'),
      duration: Number(input.duration) || 8,
      audio: input.audio && typeof input.audio === 'object' ? input.audio : {}
    },
    scenes
  };
}

async function requestPolo(input) {
  if (!poloConfigured()) return buildFallbackPlan(input);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POLO_TIMEOUT_MS);

  try {
    const response = await fetch(`${POLO_URL}/plan`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(POLO_API_KEY ? { Authorization: `Bearer ${POLO_API_KEY}` } : {})
      },
      body: JSON.stringify({
        schema: 'storyforge.polo.request.v1',
        story: String(input.story || '').trim(),
        genres: Array.isArray(input.genres) ? input.genres : [],
        visualStyle: String(input.visualStyle || 'Roblox Cinematic'),
        characterMode: String(input.characterMode || 'automatic'),
        duration: Number(input.duration) || 8,
        audio: input.audio && typeof input.audio === 'object' ? input.audio : {}
      })
    });

    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = null; }

    if (!response.ok) {
      const message = data?.error || data?.message || raw.slice(0, 300) || `HTTP ${response.status}`;
      throw new Error(`POLO request failed: ${message}`);
    }

    return normalizePlan(data, input);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  poloConfigured,
  requestPolo,
  buildFallbackPlan
};
