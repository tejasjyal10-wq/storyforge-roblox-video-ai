'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const VERSION_MARKER = 'STORYFORGE_PRODUCTION_RELIABILITY_V4';

function replaceOnce(source, search, replacement, label) {
  const first = source.indexOf(search);
  if (first < 0) throw new Error(`StoryForge reliability v4 could not find ${label}. No reliability files were changed.`);
  if (source.indexOf(search, first + search.length) >= 0) {
    throw new Error(`StoryForge reliability v4 found duplicate ${label}. No reliability files were changed.`);
  }
  return source.slice(0, first) + replacement + source.slice(first + search.length);
}

function patchMemory(source) {
  if (source.includes('STORYFORGE_MEMORY_PREFIX_PRESERVATION_V4')) return source;
  let result = replaceOnce(
    source,
    '  const cast = memory.characters.filter(character => !activeIds.size || activeIds.has(character.id)).map(character => {',
    '  // STORYFORGE_MEMORY_PREFIX_PRESERVATION_V4: include only characters assigned to this scene.\n  const cast = memory.characters.filter(character => activeIds.has(character.id)).map(character => {',
    'scene-scoped memory cast'
  );
  result = replaceOnce(
    result,
    "    const boundedPrompt = String(prompt || '').slice(-available);",
    "    // Preserve the scene's opening action and direction; trim the end, not the beginning.\n    const boundedPrompt = String(prompt || '').slice(0, available);",
    'scene prompt prefix preservation'
  );
  result = replaceOnce(
    result,
    '      prompt: `${boundedPrompt}${addition}`.slice(-maxPromptChars)',
    '      prompt: `${boundedPrompt}${addition}`',
    'memory attachment final prompt truncation'
  );
  return result;
}

function patchSelfCheck(source) {
  if (source.includes('STORYFORGE_SELF_CHECK_V4')) return source;
  let result = replaceOnce(
    source,
    "  const propIds = new Set(props.map(item => asText(item?.id)).filter(Boolean));",
    [
      "  const propIds = new Set(props.map(item => asText(item?.id)).filter(Boolean));",
      '',
      `  // STORYFORGE_SELF_CHECK_V4: reject duplicate stable IDs for locations and props.`,
      "  for (const [items, label] of [[locations, 'location'], [props, 'prop']]) {",
      '    const seen = new Set();',
      '    for (const item of items) {',
      '      const id = asText(item?.id);',
      "      if (!id) add(label + '_missing_id', 'high', 'A ' + label + ' is missing its stable ID.');",
      "      else if (seen.has(id)) add('duplicate_' + label + '_id', 'high', 'The ' + label + ' ID ' + id + ' is duplicated.');",
      '      else seen.add(id);',
      '    }',
      '  }'
    ].join('\n'),
    'duplicate world-reference self-check'
  );
  result = replaceOnce(
    result,
    "    if (scene?.locationId && locationIds.size && !locationIds.has(asText(scene.locationId))) {",
    "    if (scene?.locationId && !locationIds.has(asText(scene.locationId))) {",
    'strict location reference self-check'
  );
  result = replaceOnce(
    result,
    "    if (!asText(scene?.action)) add('missing_scene_action', 'high', `Scene ${number} has no story action.`, number);",
    [
      "    if (!asText(scene?.action)) add('missing_scene_action', 'high', `Scene ${number} has no story action.`, number);",
      '    if (characters.length && (!Array.isArray(scene?.characterIds) || scene.characterIds.length === 0)) {',
      "      add('scene_cast_unassigned', 'low', `Scene ${number} has no assigned character IDs; confirm it is an intentional no-character shot.`, number);",
      '    }'
    ].join('\n'),
    'scene cast assignment self-check'
  );
  return result;
}

function patchContinuityApi(source) {
  if (source.includes('STORYFORGE_CONTINUITY_REFERENCES_V4')) return source;
  let result = replaceOnce(
    source,
    'function normalizeSceneCount(value) {',
    [
      '// STORYFORGE_CONTINUITY_REFERENCES_V4: normalize IDs consistently before validating scene references.',
      "function normalizeEntityId(value, fallback = '') {",
      "  return cleanText(value, fallback, 80).replace(/[^a-zA-Z0-9_-]/g, '_');",
      '}',
      '',
      'function assertUniqueEntityIds(items, label) {',
      '  const seen = new Set();',
      '  for (const item of items) {',
      "    const id = cleanText(item?.id, '', 80);",
      '    if (!id) continue;',
      "    if (seen.has(id)) throw new Error('The planner returned a duplicate ' + label + ' ID: ' + id + '. Please regenerate the story plan.');",
      '    seen.add(id);',
      '  }',
      '}',
      '',
      'function normalizeSceneCount(value) {'
    ].join('\n'),
    'continuity ID helper insertion'
  );
  result = replaceOnce(
    result,
    "  const validLocationIds = new Set(locations.map(location => location.id));\n  const validPropIds = new Set(props.map(prop => prop.id));",
    "  assertUniqueEntityIds(characters, 'character');\n  assertUniqueEntityIds(locations, 'location');\n  assertUniqueEntityIds(props, 'prop');\n  const validLocationIds = new Set(locations.map(location => location.id));\n  const validPropIds = new Set(props.map(prop => prop.id));",
    'unique movie-bible reference IDs'
  );
  result = replaceOnce(
    result,
    "  const validIds = new Set(characters.map(character => character.id));\n  const scenes = rawScenes.map((scene, index) => {",
    [
      '  const validIds = new Set(characters.map(character => character.id));',
      '  // Reject unresolved references instead of silently deleting them from the scene plan.',
      '  rawScenes.forEach((scene, index) => {',
      '    const number = index + 1;',
      '    const unknownCharacters = (Array.isArray(scene?.characterIds) ? scene.characterIds : [])',
      "      .map(value => normalizeEntityId(value, '')).filter(Boolean).filter(id => !validIds.has(id));",
      "    if (unknownCharacters.length) throw new Error('Scene ' + number + ' references unknown character IDs: ' + [...new Set(unknownCharacters)].join(', ') + '.');",
      "    const locationReference = normalizeEntityId(scene?.locationId, '');",
      "    if (locationReference && !validLocationIds.has(locationReference)) throw new Error('Scene ' + number + ' references unknown location ID: ' + locationReference + '.');",
      '    const unknownProps = (Array.isArray(scene?.propIds) ? scene.propIds : [])',
      "      .map(value => normalizeEntityId(value, '')).filter(Boolean).filter(id => !validPropIds.has(id));",
      "    if (unknownProps.length) throw new Error('Scene ' + number + ' references unknown prop IDs: ' + [...new Set(unknownProps)].join(', ') + '.');",
      '  });',
      '  const scenes = rawScenes.map((scene, index) => {'
    ].join('\n'),
    'scene reference validation before normalization'
  );
  result = replaceOnce(
    result,
    "      ? scene.characterIds.map(value => cleanText(value, '', 80)).filter(value => validIds.has(value))",
    "      ? scene.characterIds.map(value => normalizeEntityId(value, '')).filter(value => validIds.has(value))",
    'normalized character references'
  );
  result = replaceOnce(
    result,
    "      locationId: validLocationIds.has(cleanText(scene?.locationId, '', 80)) ? cleanText(scene.locationId, '', 80) : '',",
    "      locationId: validLocationIds.has(normalizeEntityId(scene?.locationId, '')) ? normalizeEntityId(scene.locationId, '') : '',",
    'normalized location references'
  );
  result = replaceOnce(
    result,
    "      propIds: Array.isArray(scene?.propIds) ? scene.propIds.map(value => cleanText(value, '', 80)).filter(value => validPropIds.has(value)).slice(0, 12) : [],",
    "      propIds: Array.isArray(scene?.propIds) ? scene.propIds.map(value => normalizeEntityId(value, '')).filter(value => validPropIds.has(value)).slice(0, 12) : [],",
    'normalized prop references'
  );
  return result;
}

function patchSupervisor(source) {
  if (source.includes('STORYFORGE_SUPERVISOR_JSON_RECOVERY_V4')) return source;
  let result = replaceOnce(
    source,
    "  const activeIds = new Set((scene.characterIds || []).length\n    ? scene.characterIds\n    : allCharacters.map(character => character.id));",
    "  // STORYFORGE_SUPERVISOR_JSON_RECOVERY_V4: only inject characters assigned to this scene.\n  const activeIds = new Set(Array.isArray(scene.characterIds) ? scene.characterIds : []);",
    'scene-specific continuity guard cast'
  );
  result = replaceOnce(
    result,
    'class MasterProductionSupervisor {',
    [
      'async function callStructuredAgent({ callChat, parseJson, role, system, user, maxTokens, temperature, normalize }) {',
      '  let lastError = null;',
      '  for (let attempt = 0; attempt < 2; attempt += 1) {',
      '    // Provider errors propagate immediately; only invalid structured output is retried.',
      "    const recoveryNote = attempt === 0 ? '' : [",
      "      '',",
      "      'STRUCTURED-OUTPUT RECOVERY: the previous response could not be parsed or failed validation.',",
      "      'Validation detail: ' + cleanText(lastError?.message, 'invalid structured response', 240),",
      "      'Return the complete corrected JSON object only. Do not use markdown, omit fields, change scene count, or add commentary.'",
      "    ].join('\\n');",
      '    const raw = await callChat({',
      '      role: attempt === 0 ? role : role + \' JSON recovery\',',
      '      system: system + recoveryNote,',
      '      user: user + recoveryNote,',
      '      maxTokens,',
      '      temperature',
      '    });',
      '    try {',
      '      const parsed = parseJson(raw);',
      '      const value = typeof normalize === \'function\' ? normalize(parsed) : parsed;',
      '      return { value, attempts: attempt + 1, recovered: attempt > 0 };',
      '    } catch (error) {',
      '      lastError = error instanceof Error ? error : new Error(String(error));',
      '    }',
      '  }',
      "  throw lastError || new Error(role + ' did not return valid structured output.');",
      '}',
      '',
      'class MasterProductionSupervisor {'
    ].join('\n'),
    'structured agent recovery helper'
  );
  result = replaceOnce(
    result,
    "    const architectOutput = await this.callChat({ role: 'Story Architect', system: architectSystem, user: architectUser, maxTokens: 6500, temperature: 0.15 });\n    const plan = this.normalizePlan(this.parseJson(architectOutput), sceneCount, visualStyle);",
    [
      '    const architect = await callStructuredAgent({',
      "      callChat: this.callChat, parseJson: this.parseJson, role: 'Story Architect',",
      '      system: architectSystem, user: architectUser, maxTokens: 6500, temperature: 0.15,',
      '      normalize: value => this.normalizePlan(value, sceneCount, visualStyle)',
      '    });',
      '    const plan = architect.value;',
      '    let jsonRecoveryCount = architect.recovered ? 1 : 0;'
    ].join('\n'),
    'architect structured-output recovery'
  );
  result = replaceOnce(
    result,
    "      const raw = await this.callChat({\n        role: `Scene Production Agent ${index + 1}`,\n        system: messages.system,\n        user: messages.user,\n        maxTokens: 2600,\n        temperature: 0.2\n      });\n      const parsed = this.parseJson(raw);\n      const scenePrompt = normalizeScenePrompt(parsed, scene, index);\n      return { sceneNumber: scene.number, role: `Scene Production Agent ${index + 1}`, status: 'completed', prompt: scenePrompt };",
    [
      '      const draft = await callStructuredAgent({',
      '        callChat: this.callChat, parseJson: this.parseJson,',
      '        role: `Scene Production Agent ${index + 1}` ,',
      '        system: messages.system, user: messages.user, maxTokens: 2600, temperature: 0.2,',
      '        normalize: value => normalizeScenePrompt(value, scene, index)',
      '      });',
      '      if (draft.recovered) jsonRecoveryCount += 1;',
      "      return { sceneNumber: scene.number, role: `Scene Production Agent ${index + 1}`, status: 'completed', prompt: draft.value, jsonRecovered: draft.recovered };"
    ].join('\n'),
    'scene-agent structured-output recovery'
  );
  result = replaceOnce(
    result,
    "      const rawReview = await this.callChat({\n        role: 'Master Production Supervisor',\n        system: reviewSystem,\n        user: JSON.stringify(reviewPayload),\n        maxTokens: 5200,\n        temperature: 0.1\n      });\n      const review = normalizeReview(this.parseJson(rawReview), plan.scenes.length);",
    [
      '      const reviewed = await callStructuredAgent({',
      '        callChat: this.callChat, parseJson: this.parseJson,',
      "        role: 'Master Production Supervisor', system: reviewSystem,",
      '        user: JSON.stringify(reviewPayload), maxTokens: 5200, temperature: 0.1,',
      '        normalize: value => normalizeReview(value, plan.scenes.length)',
      '      });',
      '      if (reviewed.recovered) jsonRecoveryCount += 1;',
      '      const review = reviewed.value;'
    ].join('\n'),
    'master review structured-output recovery'
  );
  result = replaceOnce(
    result,
    '          correctionsApplied\n        },\n        sceneAgentConcurrency: this.sceneConcurrency,',
    '          correctionsApplied,\n          jsonRecoveryRetries: jsonRecoveryCount\n        },\n        recovery: { jsonRecoveryRetries: jsonRecoveryCount, retryLimitPerAgent: 1 },\n        sceneAgentConcurrency: this.sceneConcurrency,',
    'supervisor recovery report'
  );
  result = replaceOnce(
    result,
    '  normalizeReview,\n  buildFinalScenePrompt',
    '  normalizeReview,\n  callStructuredAgent,\n  buildFinalScenePrompt',
    'structured agent helper export'
  );
  return result;
}

function patchTestHarness(source) {
  if (source.includes("duration: 12, brainMode: 'strong'")) return source;
  return replaceOnce(
    source,
    "await routes.get('/plan')({ body: { storyIdea: 'Ari visits a lighthouse.', sceneCount: 2, visualStyle: 'Cinematic 3D', duration: 12 } }, res);",
    "await routes.get('/plan')({ body: { storyIdea: 'Ari visits a lighthouse.', sceneCount: 2, visualStyle: 'Cinematic 3D', duration: 12, brainMode: 'strong' } }, res);",
    'legacy supervisor integration test route mode'
  );
}

function atomicWrite(file, content) {
  const temporary = `${file}.reliability-v4-tmp`;
  fs.writeFileSync(temporary, content, 'utf8');
  fs.renameSync(temporary, file);
}

function applyProductionReliabilityV4(root = ROOT, options = {}) {
  const targets = [
    ['core/storyforge-brain-memory.js', patchMemory],
    ['core/storyforge-brain-self-check.js', patchSelfCheck],
    ['core/storyforge-continuity-api.js', patchContinuityApi],
    ['agents/master-production-supervisor.js', patchSupervisor]
  ];
  const staged = [];
  for (const [relative, patch] of targets) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file)) throw new Error(`StoryForge reliability v4 could not find ${relative}. No reliability files were changed.`);
    const before = fs.readFileSync(file, 'utf8');
    const after = patch(before);
    new vm.Script(after, { filename: relative });
    if (before !== after) staged.push({ file, relative, content: after });
  }

  const runTestFixes = options.patchTests === true ||
    process.env.npm_lifecycle_event === 'pretest' || process.env.npm_lifecycle_event === 'test' ||
    process.argv.includes('--test-fixes');
  if (runTestFixes) {
    const relative = 'tests/continuity-engine.test.js';
    const file = path.join(root, relative);
    if (fs.existsSync(file)) {
      const before = fs.readFileSync(file, 'utf8');
      const after = patchTestHarness(before);
      new vm.Script(after, { filename: relative });
      if (before !== after) staged.push({ file, relative, content: after });
    }
  }

  // Validate every generated file before replacing any source file.
  for (const item of staged) atomicWrite(item.file, item.content);
  return { version: 4, changedFiles: staged.map(item => item.relative), testHarnessUpdated: runTestFixes };
}

if (require.main === module) {
  try {
    const result = applyProductionReliabilityV4();
    console.log(result.changedFiles.length
      ? `[StoryForge] Production reliability v4 applied: ${result.changedFiles.join(', ')}`
      : '[StoryForge] Production reliability v4 is already installed.');
  } catch (error) {
    console.error(`[StoryForge] Production reliability v4 stopped safely: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  VERSION_MARKER,
  patchMemory,
  patchSelfCheck,
  patchContinuityApi,
  patchSupervisor,
  patchTestHarness,
  applyProductionReliabilityV4
};
