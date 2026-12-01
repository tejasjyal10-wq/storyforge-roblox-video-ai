'use strict';

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function inspectProductionPlan(result, expectedSceneCount) {
  const issues = [];
  const add = (code, severity, message, sceneNumber = null) => issues.push({ code, severity, message, sceneNumber });
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    add('invalid_result', 'high', 'Planner result must be an object.');
    return { ok: false, issues, errors: issues.length, warnings: 0 };
  }
  if (!result.movieBible || typeof result.movieBible !== 'object' || Array.isArray(result.movieBible)) {
    add('missing_movie_bible', 'high', 'The movie bible is missing.');
  }
  const scenes = Array.isArray(result.scenes) ? result.scenes : [];
  const prompts = Array.isArray(result.scenePrompts) ? result.scenePrompts : [];
  if (scenes.length !== expectedSceneCount) {
    add('scene_count_mismatch', 'high', `Expected ${expectedSceneCount} scenes but received ${scenes.length}.`);
  }
  if (prompts.length !== expectedSceneCount) {
    add('prompt_count_mismatch', 'high', `Expected ${expectedSceneCount} scene prompts but received ${prompts.length}.`);
  }

  const bible = result.movieBible || {};
  const characters = Array.isArray(bible.characters) ? bible.characters : [];
  const locations = Array.isArray(bible.locations) ? bible.locations : [];
  const props = Array.isArray(bible.props) ? bible.props : [];
  const characterIds = new Set();
  for (const character of characters) {
    const id = asText(character?.id);
    if (!id) add('character_missing_id', 'high', 'A character is missing its stable ID.');
    else if (characterIds.has(id)) add('duplicate_character_id', 'high', `Character ID ${id} is duplicated.`);
    else characterIds.add(id);
  }
  const locationIds = new Set(locations.map(item => asText(item?.id)).filter(Boolean));
  const propIds = new Set(props.map(item => asText(item?.id)).filter(Boolean));

  scenes.forEach((scene, index) => {
    const number = index + 1;
    if (!asText(scene?.title)) add('missing_scene_title', 'high', `Scene ${number} has no title.`, number);
    if (!asText(scene?.setting)) add('missing_scene_setting', 'high', `Scene ${number} has no setting.`, number);
    if (!asText(scene?.action)) add('missing_scene_action', 'high', `Scene ${number} has no story action.`, number);
    if (!asText(scene?.endingFrameGoal)) add('missing_ending_goal', 'medium', `Scene ${number} has no ending-frame goal.`, number);
    if (scene?.locationId && locationIds.size && !locationIds.has(asText(scene.locationId))) {
      add('unknown_location_reference', 'medium', `Scene ${number} references an unknown location.`, number);
    }
    for (const id of Array.isArray(scene?.characterIds) ? scene.characterIds : []) {
      if (!characterIds.has(asText(id))) add('unknown_character_reference', 'medium', `Scene ${number} references unknown character ${asText(id)}.`, number);
    }
    for (const id of Array.isArray(scene?.propIds) ? scene.propIds : []) {
      if (!propIds.has(asText(id))) add('unknown_prop_reference', 'medium', `Scene ${number} references unknown prop ${asText(id)}.`, number);
    }
  });

  prompts.forEach((item, index) => {
    const number = index + 1;
    const prompt = typeof item === 'string' ? item : asText(item?.prompt || item?.scenePrompt || item?.videoPrompt);
    if (!prompt) add('empty_scene_prompt', 'high', `Scene ${number} has no usable video prompt.`, number);
    if (item && typeof item === 'object' && item.sceneNumber !== undefined && Number(item.sceneNumber) !== number) {
      add('prompt_number_mismatch', 'medium', `Prompt at position ${number} is labeled as Scene ${item.sceneNumber}.`, number);
    }
  });

  // Exact repeated actions are warnings, not automatic failures: some stories
  // intentionally revisit an action from a different point of view.
  for (let index = 1; index < scenes.length; index += 1) {
    const previous = asText(scenes[index - 1]?.action).toLowerCase().replace(/\s+/g, ' ');
    const current = asText(scenes[index]?.action).toLowerCase().replace(/\s+/g, ' ');
    if (previous && current && previous === current) {
      add('repeated_adjacent_action', 'low', `Scenes ${index} and ${index + 1} have identical action text.`, index + 1);
    }
  }

  const errors = issues.filter(issue => issue.severity === 'high').length;
  const warnings = issues.length - errors;
  return { ok: errors === 0, issues, errors, warnings };
}

/** Only repairs metadata that is safe to infer from array order. Never invents story content. */
function applySafeMetadataRepairs(result) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.scenes) || !Array.isArray(result.scenePrompts)) {
    return { result, repairs: [] };
  }
  const repairs = [];
  const scenes = result.scenes.map((scene, index) => {
    const expected = index + 1;
    if (Number(scene?.number) !== expected) repairs.push(`scene_${expected}_number_normalized`);
    return { ...scene, number: expected };
  });
  const scenePrompts = result.scenePrompts.map((item, index) => {
    const expected = index + 1;
    if (item && typeof item === 'object' && Number(item.sceneNumber) !== expected) {
      repairs.push(`scene_prompt_${expected}_number_normalized`);
      return { ...item, sceneNumber: expected };
    }
    if (typeof item === 'string') return { sceneNumber: expected, prompt: item };
    return item;
  });
  return { result: { ...result, scenes, scenePrompts }, repairs };
}

function assertPlanPasses(result, expectedSceneCount) {
  const inspected = inspectProductionPlan(result, expectedSceneCount);
  if (!inspected.ok) {
    const error = new Error(`StoryForge self-check rejected the plan: ${inspected.issues.filter(item => item.severity === 'high').map(item => item.message).join(' ')}`);
    error.code = 'STORYFORGE_PLAN_SELF_CHECK_FAILED';
    error.qualityReport = inspected;
    throw error;
  }
  return inspected;
}

module.exports = { inspectProductionPlan, applySafeMetadataRepairs, assertPlanPasses };
