'use strict';

const { buildSceneDirection } = require('./scene-director');

const MAX_SCENE_PROMPT_CHARS = 4500;
const MAX_REVIEW_PASSES = 2;

function cleanText(value, fallback = '', max = 1200) {
  if (typeof value !== 'string') return fallback;
  return value.trim().slice(0, max) || fallback;
}

async function mapWithConcurrency(items, limit, mapper) {
  const source = Array.from(items || []);
  const concurrency = Math.max(1, Math.min(source.length || 1, Number(limit) || 1));
  const results = new Array(source.length);
  let nextIndex = 0;
  let firstError = null;
  async function worker() {
    while (!firstError) {
      const index = nextIndex++;
      if (index >= source.length) return;
      try {
        results[index] = await mapper(source[index], index);
      } catch (error) {
        firstError = firstError || error;
        return;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (firstError) throw firstError;
  return results;
}

function effectiveCharacterState(movieBible, scenes, sceneIndex) {
  const state = new Map();
  for (const scene of scenes.slice(0, sceneIndex)) {
    for (const change of scene.characterChanges || []) {
      const previous = state.get(change.characterId) || {};
      const updated = { ...previous };
      for (const [key, value] of Object.entries({
        appearance: change.resultingAppearance,
        clothing: change.resultingClothing,
        clothingColors: change.resultingClothingColors,
        hair: change.resultingHair,
        accessories: change.resultingAccessories
      })) {
        if (typeof value === 'string' && value.trim()) updated[key] = value.trim();
      }
      state.set(change.characterId, updated);
    }
  }
  return state;
}

function buildContinuityGuard(plan, sceneIndex, options = {}) {
  const { movieBible, scenes } = plan;
  const scene = scenes[sceneIndex];
  const allCharacters = movieBible.characters || [];
  const activeIds = new Set((scene.characterIds || []).length
    ? scene.characterIds
    : allCharacters.map(character => character.id));
  const previousStates = effectiveCharacterState(movieBible, scenes, sceneIndex);
  const characters = allCharacters.filter(character => activeIds.has(character.id)).map(character => {
    const changed = previousStates.get(character.id) || {};
    return [
      `${character.name} [${character.id}]`,
      `appearance: ${changed.appearance || character.appearance}`,
      `face: ${character.face}`,
      `hair: ${changed.hair || character.hair}`,
      `clothing: ${changed.clothing || character.clothing}`,
      `exact clothing colors: ${changed.clothingColors || character.clothingColors}`,
      `accessories: ${changed.accessories || character.accessories}`
    ].join('; ');
  });
  const location = (movieBible.locations || []).find(item => item.id === scene.locationId);
  const props = (movieBible.props || []).filter(item => (scene.propIds || []).includes(item.id));
  const lines = [
    'STORYFORGE MASTER CONTINUITY CONTRACT — APPLY TO THIS CLIP',
    `Movie: ${movieBible.title}`,
    `Shared world: ${movieBible.worldDescription}`,
    `Visual style: ${movieBible.visualStyle}. Shared color palette: ${movieBible.colorPalette}.`,
    `Location continuity: ${location ? `${location.name}: ${location.description}. Visual rules: ${location.visualRules}` : scene.setting}`,
    `Global rules: ${(movieBible.globalContinuityRules || []).join('; ') || 'Preserve the established world, visual style, geography, and timeline.'}`,
    `Characters visible in this scene: ${characters.length ? characters.join('\n').slice(0, 4200) : 'Only use characters explicitly required by the scene.'}`,
    `Shared props required in this scene: ${props.length ? props.map(item => `${item.name}: ${item.description}; ${item.visualRules}`).join('\n').slice(0, 900) : 'Do not invent or change recurring props.'}`,
    `Previous-scene continuity: ${scene.continuityFromPrevious}`,
    `Explicit character changes in this scene only: ${(scene.characterChanges || []).map(change => `${change.characterId}: ${change.reason}; resulting clothing=${change.resultingClothing || 'unchanged'}; resulting colors=${change.resultingClothingColors || 'unchanged'}; resulting hair=${change.resultingHair || 'unchanged'}`).join('\n') || 'None. Preserve every returning character exactly.'}`,
    'Do not swap, duplicate, replace, age, recolor, or redesign returning characters. Do not change faces, hairstyles, body proportions, outfits, exact clothing colors, accessories, or recurring props unless an explicit story-authorized change above requires it.',
    'Keep the world, architecture, geography, lighting logic, and visual style consistent with the shared movie bible. Do not add unplanned characters, locations, objects, captions, logos, or watermarks.',
    `This is Scene ${scene.number} of ${scenes.length}, not a standalone story. Preserve the story timeline and end at the specified transition point: ${scene.endingFrameGoal}`
  ];
  if (options.continuityLock === false) {
    lines[6] = 'Character continuity lock was disabled by the user; still keep story identity and timeline coherent.';
  }
  return lines.join('\n');
}

function buildSceneAgentMessages({ storyIdea, plan, scene, index, seconds, audio, continuityLock, previousScene }) {
  const sceneDirection = buildSceneDirection({ scene, index, seconds, visualStyle: plan.movieBible.visualStyle, previousScene });
  const outline = plan.scenes.map(item => ({
    number: item.number,
    title: item.title,
    setting: item.setting,
    action: item.action,
    continuityFromPrevious: item.continuityFromPrevious,
    endingFrameGoal: item.endingFrameGoal
  }));
  const previous = index > 0 ? outline[index - 1] : null;
  const next = index < outline.length - 1 ? outline[index + 1] : null;
  const system = [
    `You are Scene Production Agent ${index + 1}, a specialist on one scene in a shared StoryForge film.`,
    'Return ONLY valid JSON with this exact shape: {"scenePrompt":"complete video-generation prompt"}.',
    'You are not the story architect and you cannot change the movie bible, character IDs, cast, visual style, timeline, or events from the outline.',
    'Write one visually specific, action-driven video prompt for the assigned scene. Include clear character actions, environment behavior, camera movement, shot progression, emotion, and an ending that connects to the next scene.',
    'Follow the supplied Scene Director shot plan. Each shot must add new information; do not repeat the same scene or action from three or four nearly identical views.',
    'Use the shared movie bible as the single source of truth. Do not add unplanned people, costumes, props, locations, powers, or plot events.',
    'Avoid static characters merely standing still. Give the characters purposeful movement and the environment meaningful motion.',
    'Use the requested clip duration and visual style. Do not add text, subtitles, logos, or watermarks.'
  ].join('\n');
  const user = {
    originalStory: cleanText(storyIdea, '', 5000),
    sharedMovieBible: plan.movieBible,
    completeSceneOutline: outline,
    previousScene: previous,
    nextScene: next,
    assignedScene: scene,
    sceneDirectorShotPlan: sceneDirection,
    requestedDurationSeconds: seconds,
    audioDirection: audio || {},
    continuityLock: continuityLock !== false,
    task: 'Create the full video-generation prompt for assignedScene only. Keep it consistent with every other scene.'
  };
  return { system, user: JSON.stringify(user), sceneDirection };
}

function normalizeScenePrompt(value, scene, index) {
  let prompt = '';
  if (typeof value === 'string') prompt = value.trim();
  else if (value && typeof value === 'object') {
    prompt = cleanText(value.scenePrompt || value.prompt || value.videoPrompt, '', MAX_SCENE_PROMPT_CHARS);
  }
  if (!prompt) throw new Error(`Scene Agent ${index + 1} did not return a usable prompt for Scene ${scene.number}.`);
  return prompt.slice(0, MAX_SCENE_PROMPT_CHARS);
}

function buildFinalScenePrompt(scenePrompt, sceneContract, continuityGuard, maxChars = 11500) {
  const guardText = String(continuityGuard || '');
  const boundedGuard = guardText.length <= 7900
    ? guardText
    : `${guardText.slice(0, 6200)}\n[Some repetitive reference detail was shortened to fit the provider prompt limit.]\n${guardText.slice(-1500)}`;
  const mandatorySuffix = `${String(sceneContract || '').trim()}\n\n${boundedGuard}`.trim();
  const available = Math.max(0, maxChars - mandatorySuffix.length - 2);
  const prefix = String(scenePrompt || '').trim().slice(0, available);
  return `${prefix}${prefix ? '\n\n' : ''}${mandatorySuffix}`.slice(-maxChars);
}

function normalizeReview(value, sceneCount) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Master Supervisor returned an invalid review object.');
  }
  const issues = Array.isArray(value.issues) ? value.issues.slice(0, 30).map(issue => ({
    sceneNumber: Number.isInteger(Number(issue?.sceneNumber)) ? Number(issue.sceneNumber) : null,
    category: cleanText(issue?.category, 'continuity', 80),
    description: cleanText(issue?.description || issue?.issue, 'Review note', 500),
    severity: ['low', 'medium', 'high'].includes(String(issue?.severity).toLowerCase()) ? String(issue.severity).toLowerCase() : 'medium'
  })) : [];
  const corrections = Array.isArray(value.corrections) ? value.corrections.slice(0, sceneCount).map(item => ({
    sceneNumber: Number(item?.sceneNumber),
    correctedPrompt: cleanText(item?.correctedPrompt || item?.scenePrompt, '', MAX_SCENE_PROMPT_CHARS)
  })).filter(item => Number.isInteger(item.sceneNumber) && item.sceneNumber >= 1 && item.sceneNumber <= sceneCount && item.correctedPrompt) : [];
  const correctedScenes = new Set(corrections.map(item => item.sceneNumber));
  const unresolvedHighSeverity = issues.some(issue =>
    issue.severity === 'high' && (!issue.sceneNumber || !correctedScenes.has(issue.sceneNumber))
  );
  return {
    approved: (value.approved === true || value.status === 'approved') && !unresolvedHighSeverity,
    summary: cleanText(value.summary, 'Master Supervisor completed the production review.', 700),
    issues,
    corrections
  };
}

class MasterProductionSupervisor {
  constructor(options = {}) {
    if (typeof options.callChat !== 'function') throw new TypeError('MasterProductionSupervisor requires a callChat function.');
    if (typeof options.parseJson !== 'function') throw new TypeError('MasterProductionSupervisor requires a parseJson function.');
    if (typeof options.normalizePlan !== 'function') throw new TypeError('MasterProductionSupervisor requires a normalizePlan function.');
    this.callChat = options.callChat;
    this.parseJson = options.parseJson;
    this.normalizePlan = options.normalizePlan;
    this.model = cleanText(options.model, 'agnes-2.5-flash', 120);
    this.sceneConcurrency = Math.max(1, Math.min(4, Number(options.sceneConcurrency) || 3));
  }

  async run(input = {}) {
    const storyIdea = cleanText(input.storyIdea, '', 12000);
    const sceneCount = Number(input.sceneCount);
    const visualStyle = cleanText(input.visualStyle, 'Roblox Cinematic', 160);
    const seconds = [4, 8, 12].includes(Number(input.seconds)) ? Number(input.seconds) : 8;
    if (!storyIdea) throw new Error('The Master Supervisor needs the original story before production can begin.');

    const architectSystem = [
      'You are the Story Architect for StoryForge. Understand the entire supplied story before dividing it into scenes.',
      'Return ONLY valid JSON, with no markdown or commentary. Create one coherent movie bible and exactly the requested number of meaningful, chronological scenes.',
      'Characters belong to the film, not to individual scenes. Give each recurring character a stable ID and detailed appearance, face, hair, clothing, exact colors, accessories, body proportions, and distinguishing features.',
      'Never change a recurring character design or outfit between scenes unless that specific scene explicitly requires a story-driven change. New characters must be introduced intentionally and receive a stable ID.',
      'Keep one visual style, color palette, world geography, architecture, recurring props, and timeline. Do not add filler scenes or contradict the original story.',
      'For scenes, provide the setting, action, camera, emotional tone, character IDs, location ID, prop IDs, continuity from the previous scene, explicit changes, and ending-frame goal.',
      'Optional movieBible.locations entries use {"id":"location_1","name":"name","description":"visual description","visualRules":"rules"}. Optional movieBible.props entries use {"id":"prop_1","name":"name","description":"description","visualRules":"rules"}.',
      'JSON shape: {"movieBible":{"title":"string","worldDescription":"string","visualStyle":"string","colorPalette":"string","globalContinuityRules":["string"],"characters":[{"id":"character_1","name":"string","role":"string","appearance":"string","face":"string","hair":"string","clothing":"string","clothingColors":"string","accessories":"string","continuityRules":["string"]}],"locations":[],"props":[]},"scenes":[{"number":1,"title":"string","setting":"string","action":"string","camera":"string","emotionalTone":"string","characterIds":["character_1"],"locationId":"location_1","propIds":[],"continuityFromPrevious":"string","explicitChanges":[],"characterChanges":[],"endingFrameGoal":"string"}]}'
    ].join('\n');
    const architectUser = [
      `Original story:\n${storyIdea}`,
      `Genres: ${Array.isArray(input.genres) ? input.genres.map(String).join(', ') : cleanText(input.genres, 'Adventure', 180)}`,
      `Visual style: ${visualStyle}`,
      `Character mode: ${cleanText(input.characterMode, 'automatic', 40)}. Use any supplied saved character definitions, otherwise cast intentionally from the story.`,
      `Exactly ${sceneCount} scenes; each scene is a ${seconds}-second clip.`,
      'First understand the entire story, then divide it into meaningful chronological beats. Keep the full story intact across the requested scenes.'
    ].join('\n\n');
    const architectOutput = await this.callChat({ role: 'Story Architect', system: architectSystem, user: architectUser, maxTokens: 6500, temperature: 0.15 });
    const plan = this.normalizePlan(this.parseJson(architectOutput), sceneCount, visualStyle);

    const sceneDrafts = await mapWithConcurrency(plan.scenes, this.sceneConcurrency, async (scene, index) => {
      const messages = buildSceneAgentMessages({
        storyIdea, plan, scene, index, seconds,
        audio: input.audio || {},
        continuityLock: input.continuityLock
      });
      const raw = await this.callChat({
        role: `Scene Production Agent ${index + 1}`,
        system: messages.system,
        user: messages.user,
        maxTokens: 2600,
        temperature: 0.2
      });
      const parsed = this.parseJson(raw);
      const scenePrompt = normalizeScenePrompt(parsed, scene, index);
      return { sceneNumber: scene.number, role: `Scene Production Agent ${index + 1}`, status: 'completed', prompt: scenePrompt };
    });

    let prompts = sceneDrafts.map(item => item.prompt);
    let finalReview = null;
    let reviewPasses = 0;
    let correctionsApplied = 0;
    for (let pass = 1; pass <= MAX_REVIEW_PASSES; pass++) {
      reviewPasses = pass;
      const reviewSystem = [
        'You are the StoryForge Master Production Supervisor. You oversee the entire movie production, not just one scene.',
        'Review the full original story, shared movie bible, complete scene order, and all Scene Agent prompts together.',
        'Check character identity, face, hairstyle, proportions, clothing and exact colors; recurring props; world/location design; visual style and palette; chronology; scene-to-scene transitions; missing story beats; invented characters/events; and whether each scene has visible purposeful action.',
        'If a prompt has a conflict, return a corrected prompt for that scene. Preserve the story and do not alter the shared movie bible. Do not rewrite a scene that has no issue.',
        'Return ONLY JSON: {"approved":true,"summary":"short overall review","issues":[{"sceneNumber":1,"category":"character|clothing|world|timeline|story|action|transition","description":"specific issue","severity":"low|medium|high"}],"corrections":[{"sceneNumber":1,"correctedPrompt":"complete corrected prompt"}]}.',
        'Set approved=true only when every listed issue is corrected or no blocking issue remains. If a correction is needed, include the complete corrected prompt and mark approved=true only if that correction resolves the problem.'
      ].join('\n');
      const reviewPayload = {
        originalStory: storyIdea,
        movieBible: plan.movieBible,
        orderedScenes: plan.scenes,
        scenePrompts: prompts.map((prompt, index) => ({ sceneNumber: index + 1, title: plan.scenes[index].title, setting: plan.scenes[index].setting, action: plan.scenes[index].action, prompt }))
      };
      const rawReview = await this.callChat({
        role: 'Master Production Supervisor',
        system: reviewSystem,
        user: JSON.stringify(reviewPayload),
        maxTokens: 5200,
        temperature: 0.1
      });
      const review = normalizeReview(this.parseJson(rawReview), plan.scenes.length);
      finalReview = review;
      if (review.corrections.length) {
        for (const correction of review.corrections) prompts[correction.sceneNumber - 1] = correction.correctedPrompt;
        correctionsApplied += review.corrections.length;
      }
      if (review.approved) break;
      if (pass === MAX_REVIEW_PASSES) {
        throw new Error('The Master Supervisor could not approve the scene prompts after two review passes. No video clips were submitted. Review the story or try planning again.');
      }
    }

    const scenePrompts = prompts.map((prompt, index) => {
      const scene = plan.scenes[index];
      const audio = input.audio || {};
      const sceneContract = [
        `SCENE ${scene.number} — ${scene.title}. One ${seconds}-second clip in the same continuous movie.`,
        `REQUIRED SETTING: ${scene.setting}`,
        `REQUIRED STORY ACTION: ${scene.action}`,
        `CAMERA: ${scene.camera}. EMOTIONAL TONE: ${scene.emotionalTone}.`,
        `SCENE DIRECTOR: ${buildSceneDirection({ scene, index, seconds, visualStyle: plan.movieBible.visualStyle }).direction}`,
        `ENDING FRAME: ${scene.endingFrameGoal}`,
        audio.backgroundMusic ? 'Audio: suitable background music.' : 'Audio: no background music.',
        audio.soundEffects ? 'Audio: suitable environmental and action sound effects.' : 'Audio: no added sound effects.',
        audio.voiceNarration ? 'Audio: narration may be used when appropriate.' : 'Audio: no voice narration.',
        audio.characterDialogue ? 'Audio: natural character dialogue where the scene requires it.' : 'Audio: no character dialogue.',
        'Create active, readable movement; do not render a static character pose or replace the required story action.'
      ].join('\n');
      const guard = buildContinuityGuard(plan, index, { continuityLock: input.continuityLock });
      const finalPrompt = buildFinalScenePrompt(prompt, sceneContract, guard, 11500);
      return { sceneNumber: index + 1, title: scene.title, prompt: finalPrompt };
    });

    return {
      ...plan,
      scenePrompts,
      agentReport: {
        mode: 'multi-agent-supervised',
        model: this.model,
        storyArchitect: { role: 'Story Architect', status: 'completed' },
        sceneAgents: sceneDrafts.map(item => ({ sceneNumber: item.sceneNumber, role: item.role, status: item.status })),
        sceneDirector: { role: 'Scene Director Agent', status: 'completed', shotPlans: scenePrompts.map(item => ({ sceneNumber: item.sceneNumber, shotTypes: buildSceneDirection({ scene: plan.scenes[item.sceneNumber - 1], index: item.sceneNumber - 1, seconds, visualStyle: plan.movieBible.visualStyle }).shotTypes })) },
        supervisor: {
          role: 'Master Production Supervisor',
          status: 'approved',
          reviewPasses,
          summary: finalReview?.summary || 'All scene prompts passed the production review.',
          issues: finalReview?.issues || [],
          correctionsApplied
        },
        sceneAgentConcurrency: this.sceneConcurrency,
        videoWorkerDefaultConcurrency: 2,
        videoWorkerMaximumConcurrency: 3
      }
    };
  }
}

module.exports = {
  MasterProductionSupervisor,
  mapWithConcurrency,
  buildContinuityGuard,
  buildSceneAgentMessages,
  normalizeScenePrompt,
  normalizeReview,
  buildFinalScenePrompt
};
