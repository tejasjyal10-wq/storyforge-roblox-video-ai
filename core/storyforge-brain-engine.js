'use strict';

const { buildContinuityGuard, buildFinalScenePrompt } = require('../agents/master-production-supervisor');
const { attachStoryMemory } = require('./storyforge-brain-memory');
const { inspectProductionPlan, applySafeMetadataRepairs, assertPlanPasses } = require('./storyforge-brain-self-check');
const { requestStructuredJson } = require('./structured-json-retry');

const ENGINE_VERSION = 3;
const MAX_SCENE_PROMPT_CHARS = 11500;
const QUICK_MAX_TOKENS = 5600;
const STRONG_THRESHOLD = 14;
const COMPLEXITY_PATTERNS = [
  /multiple timelines|parallel timelines|parallel stories|interwoven|complex mystery|several plot twists|multi[- ]episode|time travel|simultaneously/i,
  /while .* (also|meanwhile)|at the same time|switches between|two separate groups|multiple locations at once/i,
  /mystery .* clues|investigation .* reveal|hidden identity|plot twist|branching decision|secret is revealed/i,
  /keep .* consistent|same characters? .* every scene|continuity|exact same (outfit|clothes|appearance)|do not change .* character/i,
  /detailed story|complete story|subplots|character development|multiple obstacles|several challenges/i
];

function countNamedEntities(story) {
  const words = String(story || '').match(/\b[A-Z][a-z]{2,}\b/g) || [];
  return new Set(words).size;
}

function chooseBrain(input = {}) {
  const mode = ['quick', 'strong'].includes(input.brainMode) ? input.brainMode : 'auto';
  if (mode === 'quick') return { brain: 'quick', reason: 'Quick Brain was explicitly selected.', score: 0, threshold: STRONG_THRESHOLD };
  if (mode === 'strong') return { brain: 'strong', reason: 'Strong Brain was explicitly selected.', score: 100, threshold: STRONG_THRESHOLD };

  const story = String(input.storyIdea || '');
  const scenes = Math.max(1, Number(input.sceneCount) || 1);
  const namedEntities = countNamedEntities(story);
  const complexityHits = COMPLEXITY_PATTERNS.reduce((total, pattern) => total + (pattern.test(story) ? 1 : 0), 0);
  let score = 0;
  score += scenes >= 8 ? 24 : scenes >= 5 ? 14 : scenes >= 4 ? 8 : 0;
  score += story.length >= 3200 ? 20 : story.length >= 1600 ? 12 : story.length >= 900 ? 5 : 0;
  score += Math.min(30, complexityHits * 10);
  score += namedEntities >= 8 ? 12 : namedEntities >= 5 ? 6 : 0;
  if (input.continuityLock !== false && /same character|same outfit|same clothing|continuity|consistent appearance/i.test(story)) score += 8;
  if (Array.isArray(input.genres) && input.genres.length >= 3) score += 4;
  score = Math.min(100, score);

  if (score >= STRONG_THRESHOLD) {
    return { brain: 'strong', reason: `Adaptive score ${score}/100 reached the Strong Brain director threshold (${STRONG_THRESHOLD}).`, score, threshold: STRONG_THRESHOLD };
  }
  return { brain: 'quick', reason: `Adaptive score ${score}/100; Quick Brain can safely handle this straightforward story in one pass.`, score, threshold: STRONG_THRESHOLD };
}

function sceneContract(scene, index, total, seconds, audio = {}) {
  return [
    `SCENE ${index + 1}/${total} — ${scene.title}. One ${seconds}-second clip in the same continuous movie.`,
    `SETTING: ${scene.setting}`,
    `ACTION: ${scene.action}`,
    `CAMERA: ${scene.camera}. TONE: ${scene.emotionalTone}.`,
    `ENDING FRAME: ${scene.endingFrameGoal}`,
    audio.backgroundMusic ? 'Background music enabled.' : 'No background music.',
    audio.soundEffects ? 'Sound effects enabled.' : 'No added sound effects.',
    audio.voiceNarration ? 'Narration allowed when appropriate.' : 'No narration.',
    audio.characterDialogue ? 'Natural dialogue when scene requires it.' : 'No character dialogue.',
    'Show clear continuous movement and cause-and-effect; avoid static posing.',
    'Do not add characters, props, costume changes, or location changes unless specified.'
  ].join('\n');
}

function quickSystemPrompt() {
  return [
    'You are StoryForge Quick Brain v3, the fast execution brain working under StoryForge’s story-direction rules.',
    'Complete story-to-video planning in ONE model call. Return ONLY valid JSON. No markdown or commentary. Shape:',
    '{"movieBible":{"title":"","worldDescription":"","visualStyle":"","colorPalette":"","globalContinuityRules":[],"characters":[{"id":"","name":"","role":"","appearance":"","face":"","hair":"","clothing":"","clothingColors":"","accessories":"","continuityRules":[]}],"locations":[{"id":"","name":"","description":"","visualRules":""}],"props":[{"id":"","name":"","description":"","visualRules":""}]},"scenes":[{"title":"","setting":"","action":"","camera":"","emotionalTone":"","characterIds":[],"locationId":"","propIds":[],"continuityFromPrevious":"","explicitChanges":[],"characterChanges":[],"endingFrameGoal":""}],"scenePrompts":[{"sceneNumber":1,"prompt":""}]}.',
    'Produce EXACTLY the requested number of scenes and one complete action-driven video prompt per scene. Stable IDs must match the movie bible.',
    'Think through the full story before assigning scene beats. Each scene must have a distinct purpose, concrete movement, cause-and-effect, and a transition or resolution.',
    'Preserve character face, hair, proportions, clothing, exact colors, accessories, locations, geography, recurring props, timeline, and visual style unless an explicit story event authorizes a change.',
    'Use the requested visual style. When Roblox style is requested, use Roblox-compatible stylized 3D animation and avoid photorealism.',
    'Avoid static posing. Characters must visibly act, react, move, or interact with the environment. Establish the story in scene 1 and resolve or intentionally set up the next chapter in the final scene.',
    'Use the full supplied story. Do not invent unnecessary characters, repeat the same beat in adjacent scenes, or omit the central conflict.'
  ].join('\n');
}

function annotateReport(result, data) {
  result.agentReport = result.agentReport && typeof result.agentReport === 'object' ? result.agentReport : {};
  const previousSupervisor = result.agentReport.supervisor && typeof result.agentReport.supervisor === 'object'
    ? result.agentReport.supervisor : {};
  result.agentReport.supervisor = {
    ...previousSupervisor,
    role: previousSupervisor.role || 'StoryForge Self-Check & Recovery',
    status: 'approved',
    lightweightChecks: data.qualityReport.issues.length,
    warnings: data.qualityReport.warnings,
    correctionsApplied: Number(previousSupervisor.correctionsApplied || 0) + data.repairs.length
  };
  result.agentReport.brainEngine = {
    version: ENGINE_VERSION,
    selected: data.selected,
    director: data.selected === 'polo' ? 'POLO AI Story Director' : (data.selected === 'strong' ? 'Agnes Strong Brain' : 'Adaptive routing (Quick Brain path)'),
    execution: data.selected === 'polo' ? 'POLO chunked scene planning' : 'Quick Brain',
    authority: data.selected === 'polo' ? 'polo-primary' : (data.selected === 'strong' ? 'strong-directed' : 'quick-fast'),
    reason: data.reason,
    score: data.score,
    threshold: data.threshold,
    fallbackUsed: Boolean(data.fallbackUsed),
    quickError: data.quickError || null,
    modelCalls: data.modelCalls,
    memory: { status: 'attached', scope: 'single-planning-job', fingerprint: result.storyMemory?.requestFingerprint || null },
    selfCheck: { status: 'passed', errors: data.qualityReport.errors, warnings: data.qualityReport.warnings },
    recovery: { status: data.repairs.length ? 'repaired' : 'not-needed', repairs: data.repairs }
  };
  result.agentReport.mode = data.selected === 'polo'
    ? 'polo-primary-chunked'
    : (data.selected === 'strong'
      ? (data.fallbackUsed ? 'dual-brain-v3-strong-recovery' : 'dual-brain-v3-strong-directed')
      : 'dual-brain-v3-quick');
  if (data.selected === 'polo') {
    result.agentReport.sceneCompiler = {
      role: 'StoryForge Continuity & Prompt Compiler',
      status: 'completed',
      execution: 'local continuity guards, scene contracts and deterministic validation'
    };
    delete result.agentReport.quickExecution;
  } else {
    result.agentReport.quickExecution = {
      role: 'Quick Brain Scene Compiler',
      status: 'completed',
      modelCalls: data.selected === 'quick' ? 1 : 0,
      execution: 'local formatting, memory attachment and deterministic validation'
    };
  }
}

function normalizeInput(input = {}) {
  const sceneCount = Number(input.sceneCount);
  if (!Number.isInteger(sceneCount) || sceneCount < 1 || sceneCount > 10) {
    throw new RangeError('Scene count must be a whole number from 1 to 10.');
  }
  return {
    ...input,
    storyIdea: String(input.storyIdea || '').trim().slice(0, 12000),
    sceneCount,
    genres: input.genres || '',
    visualStyle: input.visualStyle || 'Roblox Cinematic',
    characterMode: input.characterMode || 'automatic',
    seconds: [4, 8, 12].includes(Number(input.seconds)) ? Number(input.seconds) : 8,
    continuityLock: input.continuityLock !== false,
    audio: input.audio && typeof input.audio === 'object' && !Array.isArray(input.audio) ? input.audio : {}
  };
}

function isRetryablePlanningFailure(error) {
  if (!error) return false;
  if (error.brainStage === 'provider') return false;
  if (error.status || error.code && /^(ECONN|ETIMEDOUT|EAI_AGAIN|ENET|UND_ERR|ABORT)/i.test(String(error.code))) return false;
  const message = String(error.message || error).toLowerCase();
  if (/\b(429|500|502|503|504)\b|rate.?limit|queue is full|timeout|timed out|network|fetch failed|connection reset|socket hang up|unavailable|provider error|agnes \d{3}/i.test(message)) return false;
  return ['parse', 'normalization', 'quick_validation', 'self_check'].includes(error.brainStage) ||
    /json|scene prompt|self-check|scene count|movie bible|did not return/i.test(message);
}

function createStoryForgeBrainEngine({ callChat, parseJson, normalizePlan, strongBrain, poloBrain = null, model = 'agnes-2.5-flash', fallbackToStrong = true, strictPolo = String(process.env.STORYFORGE_POLO_STRICT_MODE || '').toLowerCase() === 'true' } = {}) {
  if (typeof callChat !== 'function' || typeof parseJson !== 'function' || typeof normalizePlan !== 'function' || typeof strongBrain !== 'function') {
    throw new TypeError('Dual-Brain v3 requires callChat, parseJson, normalizePlan, and strongBrain functions.');
  }

  async function finishResult(rawResult, request, decision, extra = {}) {
    let result = rawResult;
    const safe = applySafeMetadataRepairs(result);
    result = safe.result;
    const initialCheck = inspectProductionPlan(result, request.sceneCount);
    if (!initialCheck.ok) {
      const error = new Error(`StoryForge self-check rejected the plan: ${initialCheck.issues.filter(item => item.severity === 'high').map(item => item.message).join(' ')}`);
      error.code = 'STORYFORGE_PLAN_SELF_CHECK_FAILED';
      error.brainStage = 'self_check';
      error.qualityReport = initialCheck;
      throw error;
    }
    result = attachStoryMemory(result, request, MAX_SCENE_PROMPT_CHARS);
    const finalCheck = assertPlanPasses(result, request.sceneCount);
    annotateReport(result, {
      ...decision,
      ...extra,
      qualityReport: finalCheck,
      repairs: safe.repairs
    });
    return result;
  }

  async function quickRun(input = {}) {
    const request = normalizeInput(input);
    if (!request.storyIdea) throw new TypeError('Quick Brain needs a non-empty story prompt.');
    const payload = {
      storyIdea: request.storyIdea,
      sceneCount: request.sceneCount,
      genres: request.genres,
      visualStyle: request.visualStyle,
      characterMode: request.characterMode,
      seconds: request.seconds,
      continuityLock: request.continuityLock,
      audio: request.audio,
      task: 'Return a complete movie bible, a distinct chronological scene plan, and one specific action-driven video prompt for every scene in a single pass.'
    };
    let modelCalls = 0;
    let parsed;
    try {
      parsed = await requestStructuredJson({
        callChat: async options => {
          modelCalls += 1;
          return callChat(options);
        },
        parseJson,
        role: 'StoryForge Quick Brain v3',
        system: quickSystemPrompt(),
        user: JSON.stringify(payload),
        maxTokens: QUICK_MAX_TOKENS,
        temperature: 0.15,
        maxAttempts: 2,
        validate: value => {
          normalizePlan(value, request.sceneCount, request.visualStyle);
          const prompts = Array.isArray(value?.scenePrompts) ? value.scenePrompts : [];
          if (prompts.length !== request.sceneCount) {
            throw new Error(`Quick Brain returned ${prompts.length} prompts for ${request.sceneCount} scenes.`);
          }
          prompts.forEach((item, index) => {
            const promptText = typeof item === 'string' ? item : item && (item.prompt || item.scenePrompt || item.videoPrompt);
            if (typeof promptText !== 'string' || !promptText.trim()) {
              throw new Error(`Quick Brain returned an empty prompt for scene ${index + 1}.`);
            }
            if (item && typeof item === 'object' && item.sceneNumber !== undefined && Number(item.sceneNumber) !== index + 1) {
              throw new Error(`Quick Brain prompt numbering is incorrect for scene ${index + 1}.`);
            }
          });
          return value;
        }
      });
    } catch (error) {
      if (!error.brainStage) error.brainStage = 'parse';
      throw error;
    }
    let plan;
    try {
      plan = normalizePlan(parsed, request.sceneCount, request.visualStyle);
    } catch (error) {
      error.brainStage = 'normalization';
      throw error;
    }
    const prompts = Array.isArray(parsed.scenePrompts) ? parsed.scenePrompts : [];
    if (prompts.length !== plan.scenes.length) {
      const error = new Error(`Quick Brain returned ${prompts.length} prompts for ${plan.scenes.length} scenes.`);
      error.brainStage = 'quick_validation';
      throw error;
    }
    const scenePrompts = plan.scenes.map((scene, index) => {
      const item = prompts[index];
      const promptText = typeof item === 'string' ? item : item && (item.prompt || item.scenePrompt || item.videoPrompt);
      if (typeof promptText !== 'string' || !promptText.trim()) {
        const error = new Error(`Quick Brain returned an empty prompt for scene ${index + 1}.`);
        error.brainStage = 'quick_validation';
        throw error;
      }
      if (item && typeof item === 'object' && item.sceneNumber !== undefined && Number(item.sceneNumber) !== index + 1) {
        const error = new Error(`Quick Brain prompt numbering is incorrect for scene ${index + 1}.`);
        error.brainStage = 'quick_validation';
        throw error;
      }
      const guard = buildContinuityGuard(plan, index, { continuityLock: request.continuityLock });
      const finalPrompt = buildFinalScenePrompt(
        promptText.trim(),
        sceneContract(scene, index, plan.scenes.length, request.seconds, request.audio),
        guard,
        MAX_SCENE_PROMPT_CHARS
      );
      return { sceneNumber: index + 1, title: scene.title, prompt: finalPrompt };
    });
    const result = {
      ...plan,
      scenePrompts,
      agentReport: {
        mode: 'dual-brain-v3-quick',
        model,
        storyArchitect: { role: 'Quick Brain v3', status: 'completed', passes: 1 },
        sceneAgents: scenePrompts.map(prompt => ({ sceneNumber: prompt.sceneNumber, role: 'Quick Brain Scene Compiler', status: 'completed' })),
        supervisor: { role: 'StoryForge Self-Check & Recovery', status: 'approved', reviewPasses: 0, summary: 'Local structural, reference and continuity-memory checks completed.', issues: [], correctionsApplied: 0 },
        sceneAgentConcurrency: 1,
        videoWorkerDefaultConcurrency: 2,
        videoWorkerMaximumConcurrency: 3
      }
    };
    return finishResult(result, request, { selected: 'quick', reason: 'Quick Brain planning passed structured-output validation.', score: 0, threshold: STRONG_THRESHOLD }, { modelCalls, fallbackUsed: false });
  }

  async function strongRun(input = {}, decision = {}) {
    const request = normalizeInput(input);
    const result = await strongBrain(request);
    if (!result || typeof result !== 'object') throw new Error('Strong Brain returned an empty story plan.');
    return finishResult(result, request, {
      selected: 'strong',
      reason: decision.reason || 'Strong Brain directed the complete story and scene plan.',
      score: decision.score ?? 100,
      threshold: STRONG_THRESHOLD
    }, {
      modelCalls: null,
      fallbackUsed: Boolean(decision.fallbackUsed),
      quickError: decision.quickError || null
    });
  }

  async function run(input = {}) {
    const request = normalizeInput(input);
    const decision = chooseBrain(request);
    const providerMode = String(process.env.STORYFORGE_PLANNER_PROVIDER || 'auto').trim().toLowerCase();
    const strictPoloMode = strictPolo || providerMode === 'polo';
    const explicitBrainMode = ['quick', 'strong'].includes(request.brainMode);
    // An explicit POLO deployment setting takes precedence over UI brain-mode hints.
    const shouldUsePolo = poloBrain && poloBrain.configured &&
      (strictPoloMode || (!explicitBrainMode && !['agnes', 'legacy'].includes(providerMode)));

    if (shouldUsePolo) {
      try {
        const poloResult = await poloBrain.run(request);
        return finishResult(poloResult, request, {
          selected: 'polo',
          reason: 'POLO AI is the primary story planner; scenes were generated in separate bounded requests.',
          score: decision.score,
          threshold: decision.threshold
        }, {
          modelCalls: null,
          fallbackUsed: false,
          quickError: null
        });
      } catch (poloError) {
        const detail = String(poloError?.message || poloError || 'Unknown POLO planning error').slice(0, 500);
        if (strictPoloMode || !fallbackToStrong) {
          const strictError = new Error(`POLO primary planning failed; Agnes fallback is disabled: ${detail}`);
          strictError.cause = poloError;
          strictError.brainStage = 'polo';
          console.error('[StoryForge planning] POLO primary planning failed in strict mode:', detail);
          throw strictError;
        }
        console.warn('[StoryForge planning] POLO primary planning failed; using the configured Agnes recovery path:', detail);
        return strongRun(request, {
          ...decision,
          reason: 'POLO primary planning was unavailable or failed validation; the existing Agnes supervisor was used as recovery.',
          fallbackUsed: true,
          quickError: detail.slice(0, 300)
        });
      }
    }

    if (strictPoloMode && (!poloBrain || !poloBrain.configured)) {
      const missingPolo = new Error('POLO is selected as the primary planner but is not configured. Set POLO_API_BASE_URL and POLO_API_TOKEN in the StoryForge service environment.');
      missingPolo.brainStage = 'polo';
      console.error('[StoryForge planning] POLO strict mode is enabled, but the POLO adapter is not configured.');
      throw missingPolo;
    }

    if (decision.brain === 'strong') return strongRun(request, decision);
    try {
      return await quickRun(request);
    } catch (quickError) {
      if (!fallbackToStrong || !isRetryablePlanningFailure(quickError)) throw quickError;
      return strongRun(request, {
        ...decision,
        reason: 'Quick Brain output failed structural checks; Strong Brain took over story direction and recovery.',
        fallbackUsed: true,
        quickError: String(quickError.message || quickError).slice(0, 300)
      });
    }
  }

  return {
    run,
    quickRun,
    strongRun,
    chooseBrain: input => chooseBrain(input),
    model,
    version: ENGINE_VERSION
  };
}

module.exports = {
  ENGINE_VERSION,
  STRONG_THRESHOLD,
  createStoryForgeBrainEngine,
  chooseBrain,
  quickSystemPrompt,
  isRetryablePlanningFailure
};
