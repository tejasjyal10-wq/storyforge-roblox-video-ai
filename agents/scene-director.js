'use strict';

const SHOT_TYPES = ['establishing wide', 'medium action', 'close-up reaction', 'over-the-shoulder', 'detail insert', 'tracking profile', 'low-angle emphasis', 'high-angle geography', 'two-shot'];

function clean(value, fallback = '', max = 500) {
  return typeof value === 'string' ? value.trim().slice(0, max) || fallback : fallback;
}

function chooseShotTypes(scene, index, seconds, previousScene) {
  const action = clean(scene?.action, '').toLowerCase();
  const title = clean(scene?.title, '').toLowerCase();
  const text = title + ' ' + action;
  const count = seconds <= 4 ? 2 : seconds <= 8 ? 3 : 4;
  const candidates = [];
  if (/arriv|enter|approach|discover|reveal|location|journey|walk|run/.test(text)) candidates.push('establishing wide');
  if (/talk|say|ask|answer|argue|conversation|meet/.test(text)) candidates.push('over-the-shoulder', 'close-up reaction', 'two-shot');
  if (/hit|fall|jump|chase|fight|run|escape|throw|catch|move|action|crash|dance/.test(text)) candidates.push('tracking profile', 'low-angle emphasis', 'medium action');
  if (/notice|realiz|surpris|fear|sad|cry|laugh|smile|angry|react|emotion/.test(text)) candidates.push('close-up reaction');
  if (/object|phone|letter|watch|key|door|button|hand|prop/.test(text)) candidates.push('detail insert');
  candidates.push('medium action', 'close-up reaction', 'establishing wide', 'over-the-shoulder', 'tracking profile', 'two-shot');

  const previousTypes = Array.isArray(previousScene?.shotTypes) ? previousScene.shotTypes : [];
  const unique = [];
  // Rotate the scene-specific candidate order by scene position so that
  // consecutive scenes do not reuse an identical camera package.
  const rotation = Math.abs(Number(index) || 0) % Math.max(1, candidates.length);
  const orderedCandidates = rotation
    ? candidates.slice(rotation).concat(candidates.slice(0, rotation))
    : candidates;
  for (const shot of orderedCandidates) {
    if (!unique.includes(shot) && (!previousTypes.includes(shot) || unique.length >= 2)) unique.push(shot);
  }
  const fallbackRotation = Math.abs(Number(index) || 0) % SHOT_TYPES.length;
  for (let offset = 0; unique.length < count; offset += 1) {
    const shot = SHOT_TYPES[(fallbackRotation + offset) % SHOT_TYPES.length];
    if (!unique.includes(shot)) unique.push(shot);
  }
  return unique.slice(0, count);
}

function buildSceneDirection({ scene, index = 0, seconds = 8, visualStyle = 'Cinematic', previousScene = null } = {}) {
  const shotTypes = chooseShotTypes(scene, index, seconds, previousScene);
  const beats = shotTypes.map((shot, shotIndex) => {
    const labels = [
      'Orient the viewer and establish spatial geography without delaying the story.',
      'Show the main action clearly, with readable movement and screen direction.',
      'Capture a meaningful character reaction or point of view when the story supports it.',
      'Land on a clear visual beat that leads naturally into the next moment.'
    ];
    return (shotIndex + 1) + '. ' + shot + ': ' + labels[Math.min(shotIndex, labels.length - 1)];
  });
  const action = clean(scene?.action, 'Show the assigned story action.', 900);
  return {
    shotTypes,
    direction: [
      'SCENE DIRECTOR SHOT PLAN — use purposeful visual coverage, not repeated copies of one view.',
      'Visual style: ' + clean(visualStyle, 'Cinematic', 100) + '.',
      'Build ' + shotTypes.length + ' distinct shot beats across this ' + seconds + '-second clip, with motivated cuts or transitions.',
      ...beats,
      'Vary framing, camera position, and subject distance while preserving geography, screen direction, character identity, props, and action continuity.',
      'Do not replay the same action from multiple angles unless a brief, clearly motivated insert is essential. Every shot must reveal new information, action, or emotion.',
      'Avoid arbitrary camera shake, random zooms, impossible camera jumps, and repetitive angles. Keep the important action understandable.',
      'Required story action: ' + action
    ].join('\\n')
  };
}

module.exports = { SHOT_TYPES, chooseShotTypes, buildSceneDirection };
