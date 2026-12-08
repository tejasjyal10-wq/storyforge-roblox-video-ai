'use strict';

const crypto = require('node:crypto');
const { buildContinuityGuard, buildFinalScenePrompt } = require('../agents/master-production-supervisor');

const DEFAULT_POLO_API_BASE_URL = 'https://polo-ai-v2-duki.onrender.com';
const MAX_SCENE_PROMPT_CHARS = 11500;

function asText(value, fallback = '', max = 1600) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : fallback;
}

function projectKey(input) {
  const explicit = input.projectId || input.project_id || input.storyId || input.seriesId || input.seriesName;
  const source = String(explicit || input.storyIdea || 'storyforge-project').trim();
  const slug = source.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72);
  const digest = crypto.createHash('sha256').update(source).digest('hex').slice(0, 12);
  return `sf-${slug || 'project'}-${digest}`.slice(0, 100);
}

function audioContract(audio = {}) {
  return [
    audio.backgroundMusic ? 'Background music is enabled.' : 'No background music.',
    audio.soundEffects ? 'Use appropriate sound effects.' : 'No added sound effects.',
    audio.voiceNarration ? 'Narration is allowed when appropriate.' : 'No narration.',
    audio.characterDialogue ? 'Use natural character dialogue only when the scene needs it.' : 'No character dialogue.'
  ].join(' ');
}

function mapPoloPlan(plan, request) {
  if (!plan || !Array.isArray(plan.scenes) || !plan.world_bible) {
    throw new Error('POLO returned an incomplete story plan.');
  }
  const world = plan.world_bible || {};
  const characters = (Array.isArray(plan.characters) ? plan.characters : []).slice(0, 8).map((item, index) => ({
    id: asText(item?.id, `character_${index + 1}`, 80),
    name: asText(item?.name, `Character ${index + 1}`, 100),
    role: 'Story character',
    appearance: asText(item?.appearance, 'Preserve the same canonical character appearance throughout the story.', 1200),
    face: 'Preserve the same facial identity described in the canonical appearance.',
    hair: 'Preserve the hairstyle and hair color described in the canonical appearance.',
    clothing: asText(item?.outfit, 'Preserve the same canonical outfit throughout the story.', 700),
    clothingColors: 'Preserve the exact colors in the canonical outfit.',
    accessories: 'Preserve all accessories from the canonical character description.',
    continuityRules: [asText(item?.personality, '', 220), asText(item?.voice, '', 180)].filter(Boolean)
  }));

  const locationMap = new Map();
  const propMap = new Map();
  const rawScenes = plan.scenes;
  for (const scene of rawScenes) {
    const name = asText(scene?.location, 'Established story location', 300);
    const key = name.toLowerCase();
    if (!locationMap.has(key) && locationMap.size < 12) {
      const id = `location_${locationMap.size + 1}`;
      locationMap.set(key, {
        id, name,
        description: asText(scene?.environment_details, name, 700),
        visualRules: asText(scene?.continuity_notes, 'Preserve the established architecture, palette and spatial layout.', 500)
      });
    }
    for (const prop of Array.isArray(scene?.key_props) ? scene.key_props : []) {
      const label = asText(prop, '', 100);
      const propKey = label.toLowerCase();
      if (label && !propMap.has(propKey) && propMap.size < 20) {
        propMap.set(propKey, {
          id: `prop_${propMap.size + 1}`,
          name: label,
          description: `Recurring story prop: ${label}.`,
          visualRules: 'Keep the same shape, color, scale and ownership whenever this prop returns.'
        });
      }
    }
  }

  const locations = [...locationMap.values()];
  const props = [...propMap.values()];
  const locationIds = new Map(locations.map(item => [item.name.toLowerCase(), item.id]));
  const propIds = new Map(props.map(item => [item.name.toLowerCase(), item.id]));
  const validCharacterIds = new Set(characters.map(item => item.id));

  const normalizedSource = {
    movieBible: {
      title: asText(plan.title, 'Untitled Story', 120),
      worldDescription: asText(world.setting, 'A coherent animated story world.', 1400),
      visualStyle: asText(plan.visual_style, request.visualStyle || 'Roblox Cinematic', 160),
      colorPalette: asText(world.visual_palette, 'Maintain one consistent color palette.', 400),
      globalContinuityRules: Array.isArray(plan.continuity_rules) && plan.continuity_rules.length
        ? plan.continuity_rules.slice(0, 12) : [
            'Keep character appearance, hair, proportions and outfits consistent.',
            'Preserve the established world, color palette, lighting and timeline.'
          ],
      characters,
      locations,
      props
    },
    scenes: rawScenes.map((scene, index) => {
      const number = index + 1;
      const location = asText(scene?.location, 'Established story location', 300);
      const scenePropIds = (Array.isArray(scene?.key_props) ? scene.key_props : [])
        .map(prop => propIds.get(String(prop).toLowerCase()))
        .filter(Boolean);
      const characterIds = (Array.isArray(scene?.character_ids) ? scene.character_ids : [])
        .filter(id => validCharacterIds.has(id));
      const action = asText(scene?.action, 'Continue the next chronological story action.', 1200);
      return {
        number,
        title: `Scene ${number} — ${location}`.slice(0, 120),
        setting: location,
        action,
        camera: asText(scene?.camera_movement, 'Smooth tracking camera following the main action.', 350),
        emotionalTone: 'Match the emotion of the assigned story beat.',
        characterIds,
        locationId: locationIds.get(location.toLowerCase()) || '',
        propIds: scenePropIds,
        continuityFromPrevious: [
          asText(scene?.transition, '', 300),
          asText(scene?.continuity_notes, '', 500)
        ].filter(Boolean).join(' '),
        explicitChanges: [],
        characterChanges: [],
        endingFrameGoal: asText(scene?.transition, `End on the consequence of this scene's main action.`, 500)
      };
    })
  };
  return normalizedSource;
}

function buildSceneContract(scene, index, total, seconds, audio) {
  return [
    `SCENE ${index + 1}/${total} — ${scene.title}. One ${seconds}-second clip in the same continuous movie.`,
    `SETTING: ${scene.setting}`,
    `ACTION: ${scene.action}`,
    `CAMERA: ${scene.camera}. TONE: ${scene.emotionalTone}.`,
    `ENDING FRAME: ${scene.endingFrameGoal}`,
    audioContract(audio),
    'Show clear continuous movement and cause-and-effect; avoid static posing.',
    'Do not add characters, props, costume changes or locations unless specified.'
  ].join('\n');
}

function createPoloPlanningAdapter(options = {}) {
  const baseUrl = String(options.baseUrl || process.env.POLO_API_BASE_URL || DEFAULT_POLO_API_BASE_URL).trim().replace(/\/$/, '');
  const apiToken = String(options.apiToken || process.env.POLO_API_TOKEN || '').trim();
  const normalizePlan = options.normalizePlan;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 360000;
  const allowQuickFallback = options.allowQuickFallback === true ||
    String(process.env.STORYFORGE_POLO_ALLOW_QUICK_FALLBACK || '').toLowerCase() === 'true';

  let validBase = false;
  try {
    const parsed = new URL(baseUrl);
    validBase = parsed.protocol === 'https:' || parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  } catch {}
  const configured = Boolean(validBase && apiToken && typeof normalizePlan === 'function' && typeof fetchImpl === 'function');

  async function requestPlan(input) {
    if (!configured) {
      throw new Error('POLO planning is not configured. Set POLO_API_BASE_URL and POLO_API_TOKEN in the StoryForge server environment.');
    }
    const sceneCount = Number(input.sceneCount);
    const seconds = [4, 8, 12].includes(Number(input.seconds)) ? Number(input.seconds) : 8;
    const aspectRatio = ['9:16', '16:9', '1:1'].includes(input.aspectRatio) ? input.aspectRatio : '9:16';
    const promptParts = [
      String(input.storyIdea || '').trim(),
      input.genres ? `GENRES: ${Array.isArray(input.genres) ? input.genres.join(', ') : input.genres}` : '',
      input.characterMode ? `CHARACTER MODE: ${input.characterMode}` : '',
      input.continuityLock === false ? 'Character continuity lock is disabled by the user.' : 'Preserve character and world continuity.',
      input.audio && typeof input.audio === 'object' ? `AUDIO DIRECTION: ${JSON.stringify(input.audio)}` : ''
    ].filter(Boolean);
    const body = {
      project_id: projectKey(input),
      prompt: promptParts.join('\n\n').slice(0, 12000),
      scene_count: sceneCount,
      seconds_per_scene: seconds,
      visual_style: asText(input.visualStyle, 'Roblox-inspired cinematic 3D animation', 120),
      aspect_ratio: aspectRatio,
      negative_prompt: asText(input.negativePrompt, '', 2000),
      seed: Number.isInteger(Number(input.seed)) ? Math.max(0, Number(input.seed)) : 0
    };

    console.info(`[StoryForge planning] POLO request started: ${baseUrl}/api/v1/plan; scenes=${sceneCount}; project=${body.project_id}`);
    const response = await fetchImpl(`${baseUrl}/api/v1/plan`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const raw = await response.text();
    console.info(`[StoryForge planning] POLO responded: HTTP ${response.status}; bytes=${Buffer.byteLength(raw, 'utf8')}`);
    let payload;
    try { payload = JSON.parse(raw); } catch {
      throw new Error('POLO returned a non-JSON response. Check the POLO deployment and API route.');
    }
    if (!response.ok) {
      const detail = payload?.detail || payload?.error || `HTTP ${response.status}`;
      const error = new Error(`POLO planning request failed: ${String(detail).slice(0, 500)}`);
      error.status = response.status;
      throw error;
    }
    if (payload?.ok !== true || !payload.plan || typeof payload.plan !== 'object') {
      throw new Error('POLO did not return a completed structured story plan.');
    }
    if (!allowQuickFallback && (payload.polo?.fallback_used === true || payload.polo?.planner_provider === 'quick_fallback')) {
      throw new Error('POLO is currently using its deterministic Quick Brain fallback. Configure KIRA or Ollama before using POLO as the AI planner.');
    }
    if (!allowQuickFallback && payload.polo?.planner_provider && !['kira_chunked', 'ollama'].includes(payload.polo.planner_provider)) {
      throw new Error(`POLO planner provider "${payload.polo.planner_provider}" is not an approved AI provider.`);
    }
    console.info(`[StoryForge planning] POLO plan accepted: provider=${payload.polo?.planner_provider || 'unknown'}; scenes=${payload.plan.scenes?.length || 0}; fallback=${Boolean(payload.polo?.fallback_used)}`);
    return payload;
  }

  async function run(input = {}) {
    const response = await requestPlan(input);
    const sceneCount = Number(input.sceneCount);
    if (!Array.isArray(response.plan.scenes) || response.plan.scenes.length !== sceneCount) {
      throw new Error(`POLO returned ${Array.isArray(response.plan.scenes) ? response.plan.scenes.length : 0} scenes; StoryForge expected ${sceneCount}.`);
    }
    const mapped = mapPoloPlan(response.plan, input);
    const plan = normalizePlan(mapped, sceneCount, input.visualStyle);
    const seconds = [4, 8, 12].includes(Number(input.seconds)) ? Number(input.seconds) : 8;
    const audio = input.audio && typeof input.audio === 'object' ? input.audio : {};
    const negativePrompt = asText(input.negativePrompt, '', 2000);
    const scenePrompts = plan.scenes.map((scene, index) => {
      const source = response.plan.scenes[index];
      const promptParts = [
        asText(source?.visual_prompt, source?.action || scene.action, 2400),
        `VISIBLE ACTION: ${scene.action}`,
        `ENVIRONMENT: ${asText(source?.environment_details, scene.setting, 800)}`,
        `LIGHTING: ${asText(source?.lighting, response.plan.world_bible?.lighting || 'Consistent cinematic lighting.', 300)}`,
        Array.isArray(source?.key_props) && source.key_props.length ? `KEY PROPS: ${source.key_props.join(', ')}` : '',
        negativePrompt ? `AVOID: ${negativePrompt}` : ''
      ].filter(Boolean);
      const guard = buildContinuityGuard(plan, index, { continuityLock: input.continuityLock !== false });
      const prompt = buildFinalScenePrompt(
        promptParts.join('\n'),
        buildSceneContract(scene, index, plan.scenes.length, seconds, audio),
        guard,
        MAX_SCENE_PROMPT_CHARS
      );
      return { sceneNumber: index + 1, title: scene.title, prompt };
    });

    const reviewerReports = Array.isArray(response.polo?.reviewers) ? response.polo.reviewers : [];
    return {
      ...plan,
      scenePrompts,
      agentReport: {
        mode: 'polo-primary-chunked',
        model: response.polo?.planner_provider || 'POLO AI',
        storyArchitect: { role: 'POLO AI Story Director', status: 'completed', passes: 1 },
        sceneAgents: scenePrompts.map(item => ({
          sceneNumber: item.sceneNumber,
          role: 'POLO AI Scene Planner',
          status: 'completed'
        })),
        supervisor: {
          role: 'POLO Review Council',
          status: 'approved',
          reviewPasses: Number(response.polo?.repair_attempts || 0) + 1,
          summary: 'POLO validated the structured story plan before StoryForge local production checks.',
          issues: reviewerReports.flatMap(report => (report.findings || []).map(finding => ({
            role: report.role, finding
          }))),
          correctionsApplied: Number(response.polo?.repair_attempts || 0)
        },
        polo: {
          provider: response.polo?.planner_provider || 'unknown',
          plannerMode: response.polo?.planner_mode || 'unknown',
          fallbackUsed: Boolean(response.polo?.fallback_used),
          planningStrategy: 'One shared story bible plus one bounded request per scene.',
          reviewers: reviewerReports,
          warnings: Array.isArray(response.polo?.warnings) ? response.polo.warnings : []
        },
        sceneAgentConcurrency: 1,
        videoWorkerDefaultConcurrency: 2,
        videoWorkerMaximumConcurrency: 3
      }
    };
  }

  return Object.freeze({
    configured,
    baseUrl,
    run,
    provider: 'polo'
  });
}

module.exports = {
  DEFAULT_POLO_API_BASE_URL,
  projectKey,
  mapPoloPlan,
  createPoloPlanningAdapter
};
