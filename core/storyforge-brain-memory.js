'use strict';

const crypto = require('node:crypto');

function clean(value, max = 500, fallback = '') {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : fallback;
}

function list(value, maxItems = 20) {
  return Array.isArray(value) ? value.slice(0, maxItems) : [];
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20);
}

function applyCharacterChanges(state, changes) {
  for (const change of list(changes, 12)) {
    const id = clean(change?.characterId, 80);
    if (!id || !state[id]) continue;
    for (const [source, target] of [
      ['resultingAppearance', 'appearance'],
      ['resultingClothing', 'clothing'],
      ['resultingClothingColors', 'clothingColors'],
      ['resultingHair', 'hair'],
      ['resultingAccessories', 'accessories']
    ]) {
      const value = clean(change?.[source], 700);
      if (value) state[id][target] = value;
    }
  }
}

/**
 * Creates a job-scoped continuity memory. It deliberately has no global cache:
 * one user's characters or story details can never leak into another job.
 */
function buildStoryMemory(plan, input = {}) {
  if (!plan || typeof plan !== 'object' || !plan.movieBible || !Array.isArray(plan.scenes)) {
    throw new TypeError('Story memory requires a normalized movie bible and scene list.');
  }

  const bible = plan.movieBible;
  const characters = list(bible.characters, 8).map(character => ({
    id: clean(character?.id, 80),
    name: clean(character?.name, 100, 'Unnamed character'),
    role: clean(character?.role, 150),
    appearance: clean(character?.appearance, 500),
    face: clean(character?.face, 180),
    hair: clean(character?.hair, 180),
    clothing: clean(character?.clothing, 260),
    clothingColors: clean(character?.clothingColors, 160),
    accessories: clean(character?.accessories, 160),
    continuityRules: list(character?.continuityRules, 6).map(item => clean(item, 180)).filter(Boolean)
  })).filter(character => character.id);

  const locations = list(bible.locations, 12).map(location => ({
    id: clean(location?.id, 80),
    name: clean(location?.name, 100),
    description: clean(location?.description, 300),
    visualRules: clean(location?.visualRules, 220)
  })).filter(location => location.id);

  const props = list(bible.props, 20).map(prop => ({
    id: clean(prop?.id, 80),
    name: clean(prop?.name, 100),
    description: clean(prop?.description, 240),
    visualRules: clean(prop?.visualRules, 180)
  })).filter(prop => prop.id);

  const characterState = Object.create(null);
  for (const character of characters) {
    characterState[character.id] = {
      appearance: character.appearance,
      clothing: character.clothing,
      clothingColors: character.clothingColors,
      hair: character.hair,
      accessories: character.accessories
    };
  }

  const sceneLedger = [];
  const sceneStates = [];
  for (let index = 0; index < plan.scenes.length; index += 1) {
    const scene = plan.scenes[index] || {};
    sceneStates.push(JSON.parse(JSON.stringify(characterState)));
    sceneLedger.push({
      sceneNumber: index + 1,
      title: clean(scene.title, 100, `Scene ${index + 1}`),
      setting: clean(scene.setting, 240),
      event: clean(scene.action, 360),
      characterIds: list(scene.characterIds, 8).map(value => clean(value, 80)).filter(Boolean),
      locationId: clean(scene.locationId, 80),
      propIds: list(scene.propIds, 12).map(value => clean(value, 80)).filter(Boolean),
      transition: clean(scene.continuityFromPrevious, 220),
      endingFrameGoal: clean(scene.endingFrameGoal, 220),
      explicitChanges: list(scene.explicitChanges, 6).map(item => clean(item, 180)).filter(Boolean)
    });
    applyCharacterChanges(characterState, scene.characterChanges);
  }

  const stableRules = list(bible.globalContinuityRules, 10).map(item => clean(item, 220)).filter(Boolean);
  const memoryCore = {
    version: 1,
    scope: 'single-planning-job',
    title: clean(bible.title, 120, 'Untitled Story'),
    visualStyle: clean(bible.visualStyle, 120),
    colorPalette: clean(bible.colorPalette, 240),
    worldDescription: clean(bible.worldDescription, 500),
    globalContinuityRules: stableRules,
    characters,
    locations,
    props,
    sceneLedger,
    sceneStates
  };

  const compactSummary = [
    `MOVIE: ${memoryCore.title}`,
    `STYLE / PALETTE: ${memoryCore.visualStyle}; ${memoryCore.colorPalette}`,
    `WORLD: ${memoryCore.worldDescription}`,
    `CAST: ${characters.map(item => `${item.name} [${item.id}] — ${item.appearance}; hair ${item.hair}; outfit ${item.clothing}; colors ${item.clothingColors}`).join(' | ')}`,
    `LOCATIONS: ${locations.map(item => `${item.name} [${item.id}]: ${item.description}`).join(' | ')}`,
    `PROPS: ${props.map(item => `${item.name} [${item.id}]: ${item.description}`).join(' | ')}`,
    `RULES: ${stableRules.join(' | ')}`,
    `STORY ORDER: ${sceneLedger.map(item => `${item.sceneNumber}. ${item.title}: ${item.event}`).join(' | ')}`
  ].join('\n').slice(0, 4200);

  return {
    ...memoryCore,
    projectId: clean(input.projectId || input.storyId, 120),
    requestFingerprint: fingerprint({ title: memoryCore.title, sceneLedger, characters: characters.map(({ id, clothing, clothingColors }) => ({ id, clothing, clothingColors })) }),
    compactSummary
  };
}

function buildSceneMemoryContext(memory, sceneIndex) {
  if (!memory || !Array.isArray(memory.sceneLedger)) return '';
  const index = Math.max(0, Number(sceneIndex) || 0);
  const current = memory.sceneLedger[index];
  if (!current) return '';
  const activeIds = new Set(current.characterIds);
  const characterSource = memory.sceneStates?.[index] && typeof memory.sceneStates[index] === 'object' ? memory.sceneStates[index] : {};
  const cast = memory.characters.filter(character => !activeIds.size || activeIds.has(character.id)).map(character => {
    const state = characterSource[character.id] || character;
    return `${character.name} [${character.id}]: face=${character.face}; hair=${state.hair || character.hair}; outfit=${state.clothing || character.clothing}; colors=${state.clothingColors || character.clothingColors}; accessories=${state.accessories || character.accessories}`;
  });
  const prior = memory.sceneLedger.slice(Math.max(0, index - 2), index).map(scene =>
    `Scene ${scene.sceneNumber} (${scene.title}): ${scene.event}; ending: ${scene.endingFrameGoal}`
  );
  const location = memory.locations.find(item => item.id === current.locationId);
  const propLines = memory.props.filter(item => current.propIds.includes(item.id)).map(item => `${item.name} [${item.id}]: ${item.description}; ${item.visualRules}`);
  return [
    'STORYFORGE PERSISTENT MEMORY — JOB-SCOPED CONTINUITY FACTS',
    `Story: ${memory.title}. Style: ${memory.visualStyle}. Palette: ${memory.colorPalette}.`,
    `World anchor: ${memory.worldDescription}`,
    `Returning character state at start of this scene: ${cast.join(' | ') || 'Use only the cast explicitly required by this scene.'}`,
    location ? `Location anchor: ${location.name} — ${location.description}. Rules: ${location.visualRules}` : '',
    propLines.length ? `Recurring props: ${propLines.join(' | ')}` : '',
    prior.length ? `Recent story history: ${prior.join(' | ')}` : 'This is the opening scene; establish the world and cast.',
    `Current scene: ${current.sceneNumber} — ${current.title}. Continue its assigned event; do not replay previous scenes.`,
    `Global rules: ${memory.globalContinuityRules.join(' | ')}`
  ].filter(Boolean).join('\n').slice(0, 2100);
}

function attachStoryMemory(plan, input = {}, maxPromptChars = 11500) {
  const memory = buildStoryMemory(plan, input);
  const scenePrompts = plan.scenePrompts.map((item, index) => {
    const prompt = typeof item === 'string' ? item : item?.prompt;
    const context = buildSceneMemoryContext(memory, index);
    const addition = `\n\n${context}`;
    const available = Math.max(0, maxPromptChars - addition.length);
    const boundedPrompt = String(prompt || '').slice(-available);
    return {
      ...(typeof item === 'object' && item ? item : { sceneNumber: index + 1 }),
      sceneNumber: index + 1,
      prompt: `${boundedPrompt}${addition}`.slice(-maxPromptChars)
    };
  });
  return { ...plan, scenePrompts, storyMemory: memory };
}

module.exports = { buildStoryMemory, buildSceneMemoryContext, attachStoryMemory };
