'use strict';

(() => {
  const MAX_SCENES = 10;
  const CONFIG_KEY = 'storyforge_config';
  const PERSISTED_CONFIG_KEY = 'storyforge_config_persistent';
  const DRAFT_KEY = 'storyforge_continuity_draft';
  const BATCH_PREFIX = 'storyforge_continuity_batch_';
  const MONITOR_WINDOW_MS = 45 * 60 * 1000;
  const POLL_INTERVAL_MS = 10000;

  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  function getConfig() {
    try {
      const session = sessionStorage.getItem(CONFIG_KEY);
      if (session) return JSON.parse(session);
    } catch {}
    try {
      const saved = localStorage.getItem(PERSISTED_CONFIG_KEY);
      if (saved) {
        const config = JSON.parse(saved);
        sessionStorage.setItem(CONFIG_KEY, JSON.stringify(config));
        return config;
      }
    } catch {}
    return null;
  }

  function batchKey(config) { return `${BATCH_PREFIX}${String(config.id || 'default')}`; }
  function readBatch(config) {
    try {
      const value = localStorage.getItem(batchKey(config));
      return value ? JSON.parse(value) : null;
    } catch { return null; }
  }
  function saveBatch(config, state) {
    state.updatedAt = new Date().toISOString();
    localStorage.setItem(batchKey(config), JSON.stringify(state));
  }

  function initStudio() {
    const form = document.getElementById('studioForm');
    const duration = document.getElementById('duration');
    if (!form || !duration || document.getElementById('storyforgeContinuitySettings')) return;
    const field = duration.closest('.setting-field');
    if (!field) return;

    const wrapper = document.createElement('div');
    wrapper.id = 'storyforgeContinuitySettings';
    wrapper.className = 'setting-field';
    wrapper.style.cssText = 'grid-column:1/-1;margin-top:12px;padding:16px;border:1px solid rgba(122,160,210,.28);border-radius:12px;background:rgba(26,42,66,.35)';
    wrapper.innerHTML = `
      <label for="storySceneCount">NUMBER OF SCENES</label>
      <select id="storySceneCount" name="storySceneCount" style="width:100%;margin:8px 0 10px">
        <option value="1">1 scene</option><option value="2">2 scenes</option><option value="3">3 scenes</option>
        <option value="5" selected>5 scenes</option><option value="8">8 scenes</option><option value="10">10 scenes</option><option value="custom">Custom</option>
      </select>
      <div id="storyCustomSceneCountWrap" hidden>
        <label for="storyCustomSceneCount">CUSTOM SCENE COUNT (1–${MAX_SCENES})</label>
        <input id="storyCustomSceneCount" type="number" min="1" max="${MAX_SCENES}" step="1" value="5" style="width:100%;margin:8px 0 10px">
      </div>
      <label style="display:flex;align-items:center;gap:10px;margin:12px 0">
        <input id="storyContinuityLock" type="checkbox" checked style="width:auto">
        <span><strong>Character & World Continuity Lock</strong><small style="display:block;opacity:.8">Keep recurring characters, faces, hairstyles, outfits, colors, accessories, and visual style consistent.</small></span>
      </label>
      <label style="display:flex;align-items:flex-start;gap:10px;margin:12px 0">
        <input id="storyCharacterReference" type="checkbox" checked style="width:auto;margin-top:3px">
        <span><strong>Create one shared character reference sheet</strong><small style="display:block;opacity:.8">One image-generation request reused for each scene. Provider pricing or quota may apply.</small></span>
      </label>
      <div style="margin:12px 0">
        <label for="storyVideoWorkers">PARALLEL VIDEO WORKERS</label>
        <select id="storyVideoWorkers" style="width:100%;margin:8px 0">
          <option value="1">1 worker — safer, slower</option>
          <option value="2" selected>2 workers — recommended</option>
          <option value="3">3 workers — higher provider load</option>
        </select>
        <small style="display:block;opacity:.78">Workers generate different scenes at the same time. Provider capacity and queue limits still apply.</small>
      </div>
      <p id="storySceneEstimate" style="margin:8px 0 0;opacity:.8;font-size:.9em">Estimated total: 8 seconds.</p>
      <p style="margin:6px 0 0;opacity:.68;font-size:.82em">Each scene is a separate 4, 8, or 12-second clip. Up to 10 scenes per story in this release.</p>`;
    field.insertAdjacentElement('afterend', wrapper);

    const sceneSelect = wrapper.querySelector('#storySceneCount');
    const customWrap = wrapper.querySelector('#storyCustomSceneCountWrap');
    const customInput = wrapper.querySelector('#storyCustomSceneCount');
    const lockInput = wrapper.querySelector('#storyContinuityLock');
    const referenceInput = wrapper.querySelector('#storyCharacterReference');
    const workerInput = wrapper.querySelector('#storyVideoWorkers');
    const estimate = wrapper.querySelector('#storySceneEstimate');

    function count() {
      return sceneSelect.value === 'custom'
        ? Math.max(1, Math.min(MAX_SCENES, Math.floor(Number(customInput.value) || 1)))
        : Number(sceneSelect.value);
    }
    function update() {
      customWrap.hidden = sceneSelect.value !== 'custom';
      const seconds = Number(duration.value) || 8;
      estimate.textContent = `Estimated total: ${count() * seconds} seconds (${count()} clips × ${seconds} seconds).`;
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify({ sceneCount: sceneSelect.value, customSceneCount: customInput.value, continuityLock: lockInput.checked, generateCharacterReference: referenceInput.checked, videoWorkers: workerInput.value }));
      } catch {}
    }
    try {
      const saved = JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}');
      if (saved.sceneCount) sceneSelect.value = String(saved.sceneCount);
      if (saved.customSceneCount) customInput.value = saved.customSceneCount;
      if (typeof saved.continuityLock === 'boolean') lockInput.checked = saved.continuityLock;
      if (typeof saved.generateCharacterReference === 'boolean') referenceInput.checked = saved.generateCharacterReference;
      if ([1, 2, 3].includes(Number(saved.videoWorkers))) workerInput.value = String(saved.videoWorkers);
    } catch {}
    [sceneSelect, customInput, lockInput, referenceInput, workerInput, duration].forEach(element => {
      element.addEventListener('input', update);
      element.addEventListener('change', update);
    });
    update();

    // Capture-phase handler intentionally replaces the existing single-form submit so the new fields are saved.
    form.addEventListener('submit', event => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const idea = String(document.getElementById('storyIdea')?.value || '').trim();
      if (!idea) {
        document.getElementById('storyIdea')?.focus();
        alert('Please enter your story idea first.');
        return;
      }
      const sceneCount = count();
      if (sceneCount < 1 || sceneCount > MAX_SCENES) {
        alert(`Choose between 1 and ${MAX_SCENES} scenes.`);
        return;
      }
      const genre = form.querySelector('input[name="genre"]:checked')?.value || 'Adventure';
      const customGenres = document.getElementById('customGenres')?.value || '';
      const durationSeconds = [4, 8, 12].includes(Number(duration.value)) ? Number(duration.value) : 8;
      const extraGenres = customGenres.split(',').map(value => value.trim()).filter(Boolean);
      const config = {
        id: `story_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
        projectId: String(document.getElementById('storyProjectName')?.value || '').trim().slice(0, 100),
        storyIdea: idea,
        genres: [...new Set([genre, ...extraGenres])],
        mainGenre: genre,
        customGenres,
        characterMode: form.querySelector('input[name="characterMode"]:checked')?.value || 'automatic',
        visualStyle: document.getElementById('visualStyle')?.value || 'Roblox Cinematic',
        duration: durationSeconds,
        quality: document.getElementById('quality')?.value || 'High',
        audio: {
          backgroundMusic: Boolean(form.querySelector('[name="backgroundMusic"]')?.checked),
          soundEffects: Boolean(form.querySelector('[name="soundEffects"]')?.checked),
          voiceNarration: Boolean(form.querySelector('[name="voiceNarration"]')?.checked),
          characterDialogue: Boolean(form.querySelector('[name="characterDialogue"]')?.checked)
        },
        continuityEngine: true,
        sceneCount,
        continuityLock: lockInput.checked,
        generateCharacterReference: lockInput.checked && referenceInput.checked,
        videoWorkers: Math.max(1, Math.min(3, Number(workerInput.value) || 2)),
        createdAt: new Date().toISOString(),
        status: 'ready'
      };
      try {
        sessionStorage.setItem(CONFIG_KEY, JSON.stringify(config));
        localStorage.setItem(PERSISTED_CONFIG_KEY, JSON.stringify(config));
        localStorage.removeItem(batchKey(config));
      } catch (error) {
        alert(`Unable to save your story settings: ${error.message}`);
        return;
      }
      window.location.href = '/production.html';
    }, true);
  }

  function initProduction() {
    const config = getConfig();
    if (!config || config.continuityEngine !== true) return;
    const button = document.getElementById('generateVideoBtn');
    const status = document.getElementById('generationStatus');
    const progressText = document.getElementById('progressPercentage');
    const progressFill = document.getElementById('progressFill');
    const promptBox = document.getElementById('generationPrompt');
    const mainVideo = document.getElementById('productionVideo');
    const placeholder = document.getElementById('videoPlaceholder');
    if (!button || !status) return;

    // Prevent the legacy single-clip listener from competing with this story batch.
    try {
      sessionStorage.removeItem('storyforge_last_job');
      sessionStorage.removeItem('storyforge_last_job_story_id');
    } catch {}

    const total = Math.max(1, Math.min(MAX_SCENES, Number(config.sceneCount) || 1));
    const seconds = [4, 8, 12].includes(Number(config.duration)) ? Number(config.duration) : 8;
    let state = readBatch(config) || {
      version: 1, storyId: config.id, status: 'not_started', sceneCount: total,
      plan: null, referenceImageUrl: null, nextSceneIndex: 0, currentJobId: null,
      completedScenes: [], inFlightJobs: {}, sceneAttempts: {}, workerStatuses: {}, lastError: null
    };
    if (!state.inFlightJobs || typeof state.inFlightJobs !== 'object' || Array.isArray(state.inFlightJobs)) state.inFlightJobs = {};
    if (!state.sceneAttempts || typeof state.sceneAttempts !== 'object') state.sceneAttempts = {};
    if (!state.workerStatuses || typeof state.workerStatuses !== 'object') state.workerStatuses = {};
    if (state.currentJobId && !Object.keys(state.inFlightJobs).length) {
      const legacyIndex = Math.max(0, Math.min(total - 1, state.currentSceneNumber ? Number(state.currentSceneNumber) - 1 : Number(state.nextSceneIndex) || 0));
      state.inFlightJobs[String(legacyIndex)] = { jobId: state.currentJobId, prompt: state.currentPrompt || '', title: state.plan?.scenes?.[legacyIndex]?.title || `Scene ${legacyIndex + 1}`, submittedAt: new Date().toISOString(), status: 'generating' };
      state.currentJobId = null;
      state.legacyJobMigrated = true;
    }
    let busy = false;

    function setStatus(message, kind = 'info') {
      status.textContent = message;
      status.dataset.kind = kind;
    }
    function setProgress(value) {
      const safe = Math.max(0, Math.min(100, Number(value) || 0));
      if (progressText) progressText.textContent = `${Math.round(safe)}%`;
      if (progressFill) progressFill.style.width = `${safe}%`;
    }
    function persist() { saveBatch(config, state); state.legacyJobMigrated = false; }
    if (state.legacyJobMigrated) persist();

    async function api(url, options = {}) {
      const response = await fetch(url, {
        ...options,
        headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
      return data;
    }

    async function createPlan() {
      setStatus('Planning the complete movie and locking character identities…', 'working');
      state.status = 'planning';
      persist();
      const data = await api('/api/continuity/plan', {
        method: 'POST',
        body: JSON.stringify({ storyIdea: config.storyIdea, projectId: config.projectId || config.id, genres: config.genres, visualStyle: config.visualStyle, characterMode: config.characterMode, sceneCount: total, duration: seconds, continuityLock: config.continuityLock !== false, audio: config.audio || {} })
      });
      if (!data.ok || !data.movieBible || !Array.isArray(data.scenes) || data.scenes.length !== total || !Array.isArray(data.scenePrompts) || data.scenePrompts.length !== total || data.agentReport?.supervisor?.status !== 'approved') {
        throw new Error('The planner did not return the complete requested scene plan. No clips were submitted.');
      }
      state.plan = { movieBible: data.movieBible, scenes: data.scenes, scenePrompts: data.scenePrompts, agentReport: data.agentReport, plannerModel: data.plannerModel, supervisorModel: data.supervisorModel };
      state.supervisorStatus = 'approved';
      state.status = 'planned';
      persist();
      renderMovieBible();
    }

    async function createReferenceSheet() {
      const characters = state.plan?.movieBible?.characters || [];
      if (!config.generateCharacterReference || !config.continuityLock || !characters.length || state.referenceImageUrl) return;
      setStatus('Creating one shared character reference sheet for every scene…', 'working');
      state.status = 'creating_reference';
      persist();
      const data = await api('/api/continuity/reference', {
        method: 'POST', body: JSON.stringify({ movieBible: state.plan.movieBible })
      });
      if (!data.imageUrl) throw new Error('The character reference service did not return an image URL.');
      state.referenceImageUrl = data.imageUrl;
      state.status = 'planned';
      persist();
      renderMovieBible();
    }

    function renderMovieBible() {
      let panel = document.getElementById('storyforgeMovieBible');
      if (!panel) {
        panel = document.createElement('section');
        panel.id = 'storyforgeMovieBible';
        panel.style.cssText = 'margin:20px 0;padding:16px;border:1px solid rgba(100,150,210,.35);border-radius:14px;background:#101827;color:#e7edf7';
        const videoSection = document.querySelector('.video-section');
        videoSection?.appendChild(panel);
      }
      if (!state.plan) return;
      const bible = state.plan.movieBible;
      const chars = bible.characters.map(character => `<li><strong>${esc(character.name)}</strong> — ${esc(character.appearance)} <br><span style="opacity:.8">Clothing: ${esc(character.clothing)} (${esc(character.clothingColors)}) · Hair: ${esc(character.hair)}</span></li>`).join('');
      const report = state.plan.agentReport || {};
      const agents = Array.isArray(report.sceneAgents) ? report.sceneAgents : [];
      const agentRows = agents.map(agent => `<li>Scene ${esc(agent.sceneNumber)} — ${esc(agent.role)}: <strong>${esc(agent.status)}</strong></li>`).join('');
      const review = report.supervisor || {};
      const reviewNotes = Array.isArray(review.issues) && review.issues.length
        ? `<ul>${review.issues.map(issue => `<li>Scene ${esc(issue.sceneNumber || '—')}: ${esc(issue.description)}</li>`).join('')}</ul>`
        : '<p style="opacity:.8">No blocking continuity issues were reported.</p>';
      const completedNumbers = new Set((state.completedScenes || []).map(clip => Number(clip.number)));
      const workerRows = state.plan.scenes.map((scene, index) => {
        const live = state.workerStatuses?.[String(index + 1)] || (completedNumbers.has(index + 1) ? 'completed' : 'waiting');
        return `<li>Scene ${index + 1} — <strong>${esc(live)}</strong></li>`;
      }).join('');
      panel.innerHTML = `<h2 style="margin-top:0">Movie Memory — ${esc(bible.title)}</h2><p>${esc(bible.worldDescription)}</p><p><strong>Visual style:</strong> ${esc(bible.visualStyle)} · <strong>Palette:</strong> ${esc(bible.colorPalette)}</p><h3>Locked Characters</h3><ul>${chars || '<li>No named characters were returned by the planner.</li>'}</ul><h3>Production AI Team</h3><p><strong>Story Architect:</strong> ${esc(report.storyArchitect?.status || 'not available')} · <strong>Scene Agents:</strong> ${agents.length}/${state.plan.scenes.length} prepared</p><ul>${agentRows}</ul><h3>Master Supervisor</h3><p><strong>Status:</strong> ${esc(review.status || 'not reviewed')} · <strong>Review passes:</strong> ${esc(review.reviewPasses || 0)}</p><p>${esc(review.summary || '')}</p>${reviewNotes}<h3>Live Video Worker Status</h3><ul>${workerRows}</ul><p><strong>Scenes planned:</strong> ${state.plan.scenes.length}${state.referenceImageUrl ? ' · Shared character reference ready' : ''} · <strong>Video workers:</strong> ${Math.max(1, Math.min(3, Number(config.videoWorkers) || 2))}</p>`;
    }

    function buildScenePrompt(scene, index) {
      const prepared = state.plan?.scenePrompts?.[index]?.prompt;
      if (typeof prepared === 'string' && prepared.trim()) return prepared;
      const bible = state.plan.movieBible;
      const allCharacters = bible.characters || [];
      const activeIds = new Set((scene.characterIds || []).length ? scene.characterIds : allCharacters.map(character => character.id));
      const effectiveStates = new Map();
      // Carry forward only explicit, story-authorized changes from earlier scenes.
      for (const previousScene of state.plan.scenes.slice(0, index)) {
        for (const change of previousScene.characterChanges || []) {
          const prior = effectiveStates.get(change.characterId) || {};
          effectiveStates.set(change.characterId, { ...prior, ...Object.fromEntries(Object.entries({
            appearance: change.resultingAppearance, clothing: change.resultingClothing,
            clothingColors: change.resultingClothingColors, hair: change.resultingHair,
            accessories: change.resultingAccessories
          }).filter(([, value]) => Boolean(value))) });
        }
      }
      const characterList = allCharacters.filter(character => activeIds.has(character.id)).map(character => {
        const changed = effectiveStates.get(character.id) || {};
        return `IDENTITY LOCK — ${character.name} (${character.id}): ${changed.appearance || character.appearance} Face: ${character.face} Hair: ${changed.hair || character.hair} Clothing: ${changed.clothing || character.clothing} Exact colors: ${changed.clothingColors || character.clothingColors} Accessories: ${changed.accessories || character.accessories}`;
      }).join('\n').slice(0, 6200);
      const activeCharacters = allCharacters.filter(character => activeIds.has(character.id)).map(character => character.name);
      const audio = config.audio || {};
      const promptParts = [
        `Create Scene ${index + 1} of ${total} in the SAME continuous movie. This is one ${seconds}-second clip, not a new story.`,
        `MOVIE: ${bible.title}. STORY SYNOPSIS: ${String(config.storyIdea || '').slice(0, 1500)}`,
        `WORLD LOCK: ${bible.worldDescription}`,
        `VISUAL STYLE LOCK: ${bible.visualStyle || config.visualStyle}. COLOR PALETTE LOCK: ${bible.colorPalette}.`,
        `GLOBAL CONTINUITY RULES: ${(bible.globalContinuityRules || []).join('; ') || 'Keep character identity, clothing, world design, and visual style consistent.'}`,
        config.continuityLock ? `CHARACTER CONTINUITY LOCK (mandatory):\n${characterList}\nNever redesign, replace, age, recolor, or change the face, hair, body proportions, outfit, clothing colors, or accessories of any recurring character. Keep a character's clothing exactly the same as in prior scenes unless an explicit story change is listed below. Do not add unplanned characters.` : 'Maintain reasonable story and visual consistency.',
        `CHARACTERS VISIBLE IN THIS SCENE: ${activeCharacters.length ? activeCharacters.join(', ') : 'Only characters required by the scene; keep any recurring character designs unchanged.'}`,
        `SCENE SETTING: ${scene.setting}`,
        `SCENE ACTION: ${scene.action}`,
        `CAMERA: ${scene.camera}. EMOTIONAL TONE: ${scene.emotionalTone}.`,
        `CONTINUITY FROM PREVIOUS SCENE: ${scene.continuityFromPrevious}`,
        `EXPLICIT STORY-REQUIRED CHANGES ONLY: ${(scene.explicitChanges || []).length ? scene.explicitChanges.join('; ') : 'None. Do not change appearance or clothing.'} ${(scene.characterChanges || []).map(change => `${change.characterId}: ${change.reason}; new appearance=${change.resultingAppearance || 'unchanged'}; new clothing=${change.resultingClothing || 'unchanged'}; new colors=${change.resultingClothingColors || 'unchanged'}; new hair=${change.resultingHair || 'unchanged'}; new accessories=${change.resultingAccessories || 'unchanged'}`).join('\n')}`,
        `END THIS CLIP WITH: ${scene.endingFrameGoal}`,
        audio.backgroundMusic ? 'Use suitable background music.' : 'Do not add background music.',
        audio.soundEffects ? 'Use suitable environmental and action sound effects.' : 'Avoid sound effects.',
        audio.voiceNarration ? 'Add voice narration only where appropriate.' : 'No voice narration.',
        audio.characterDialogue ? 'Use natural character dialogue when relevant.' : 'No character dialogue.',
        'Use the supplied shared character reference image as the visual source of truth when present. Keep framing, design, color, and lighting consistent. No captions, logos, watermarks, or unrelated visual changes.'
      ];
      let prompt = promptParts.join('\n\n');
      if (prompt.length > 11500) {
        prompt = `${prompt.slice(0, 10800)}\n\nMANDATORY FINAL GUARD: Preserve the exact same established characters, faces, hair, outfits, colors, accessories, and movie style. Only apply explicit story-authorized changes.`;
      }
      return prompt;
    }

    async function pollJob(jobId, sceneNumber) {
      const deadline = Date.now() + MONITOR_WINDOW_MS;
      let checks = 0;
      while (Date.now() < deadline) {
        checks += 1;
        setStatus(`Generating scene ${sceneNumber} of ${total}… status check ${checks}.`, 'working');
        const data = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
        if (data.status === 'completed' && data.videoUrl) return data.videoUrl;
        if (data.status === 'failed' || data.status === 'cancelled') {
          const error = new Error(data.error || `Scene ${sceneNumber} failed.`);
          error.permanent = true;
          throw error;
        }
        if (data.status === 'retry_wait' && Number(data.retryAfterMs) > 0) {
          const waitMs = Math.min(Number(data.retryAfterMs), 300000, Math.max(1000, deadline - Date.now()));
          setStatus(`Provider queue is busy. Scene ${sceneNumber} will retry automatically.`, 'working');
          await wait(waitMs);
        } else {
          const overall = ((state.nextSceneIndex + Math.min(.8, checks * .025)) / total) * 100;
          setProgress(overall);
          await wait(Math.min(POLL_INTERVAL_MS, Math.max(1000, deadline - Date.now())));
        }
      }
      const error = new Error(`Monitoring paused after 45 minutes. Scene ${sceneNumber} remains saved. Press RESUME STORY GENERATION to reconnect without creating a duplicate job.`);
      error.monitoringPaused = true;
      throw error;
    }

    function renderGallery() {
      let gallery = document.getElementById('storyforgeSceneGallery');
      if (!gallery) {
        gallery = document.createElement('section');
        gallery.id = 'storyforgeSceneGallery';
        gallery.style.cssText = 'margin:24px 0;padding:18px;border-radius:14px;background:#111827;color:#edf3fb';
        const videoSection = document.querySelector('.video-section');
        videoSection?.appendChild(gallery);
      }
      gallery.innerHTML = `<h2 style="margin-top:0">Generated Scene Clips (${state.completedScenes.length}/${total})</h2><p style="opacity:.75">Each scene is a separate video clip. This release does not yet stitch the clips into one MP4.</p>`;
      for (const clip of [...state.completedScenes].sort((a, b) => a.number - b.number)) {
        const card = document.createElement('article');
        card.style.cssText = 'margin:14px 0;padding:12px;border:1px solid #34445d;border-radius:12px';
        const heading = document.createElement('h3');
        heading.textContent = `Scene ${clip.number}: ${clip.title}`;
        const player = document.createElement('video');
        player.controls = true;
        player.playsInline = true;
        player.src = clip.videoUrl;
        player.style.cssText = 'width:100%;max-height:360px;background:#000;border-radius:8px';
        const link = document.createElement('a');
        link.href = clip.videoUrl;
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = 'Open / download this scene clip';
        link.style.cssText = 'display:inline-block;margin-top:10px;color:#9ecbff';
        card.append(heading, player, link);
        gallery.appendChild(card);
      }
      if (state.completedScenes.length && mainVideo && state.completedScenes[0]?.videoUrl) {
        mainVideo.src = state.completedScenes[0].videoUrl;
        mainVideo.style.display = 'block';
        placeholder && (placeholder.style.display = 'none');
      }
    }

    async function runBatch() {
      if (busy) return;
      busy = true;
      button.disabled = true;
      button.textContent = 'STORY GENERATION RUNNING…';
      try {
        if (state.status === 'completed') {
          const restart = window.confirm('This story has already been generated. Start a new set of clips?');
          if (!restart) return;
          localStorage.removeItem(batchKey(config));
          state = { version: 2, storyId: config.id, status: 'not_started', sceneCount: total, plan: null, referenceImageUrl: null, nextSceneIndex: 0, currentJobId: null, completedScenes: [], inFlightJobs: {}, sceneAttempts: {}, workerStatuses: {}, lastError: null };
        }
        if (!state.plan) await createPlan();
        renderMovieBible();
        if (config.continuityLock && config.generateCharacterReference) await createReferenceSheet();

        const workerLimit = Math.max(1, Math.min(3, Number(config.videoWorkers) || 2));
        const deadline = Date.now() + MONITOR_WINDOW_MS;
        const completedNumbers = () => new Set(state.completedScenes.map(clip => Number(clip.number)));
        const activeEntries = () => Object.entries(state.inFlightJobs || {});
        const nextPendingScenes = () => {
          const done = completedNumbers();
          const active = new Set(activeEntries().map(([key]) => Number(key)));
          return Array.from({ length: total }, (_, index) => index).filter(index => !done.has(index + 1) && !active.has(index));
        };
        function syncNextSceneIndex() {
          const done = completedNumbers();
          let index = 0;
          while (index < total && done.has(index + 1)) index += 1;
          state.nextSceneIndex = index;
        }
        async function submitScene(index) {
          const scene = state.plan.scenes[index];
          const prompt = buildScenePrompt(scene, index);
          state.workerStatuses[String(index + 1)] = 'submitting';
          renderMovieBible();
          state.status = 'submitting_scenes';
          persist();
          if (promptBox) promptBox.value = prompt;
          const payload = { prompt, seconds, aspect_ratio: '16:9' };
          if (state.referenceImageUrl) payload.reference_images = [state.referenceImageUrl];
          const job = await api('/api/generate', { method: 'POST', body: JSON.stringify(payload) });
          if (!job.jobId) throw new Error(`The generation service did not return a job ID for Scene ${index + 1}.`);
          state.sceneAttempts[String(index)] = (Number(state.sceneAttempts[String(index)]) || 0) + 1;
          state.inFlightJobs[String(index)] = {
            jobId: job.jobId,
            prompt,
            title: scene.title,
            submittedAt: new Date().toISOString(),
            status: job.status || 'queued'
          };
          state.workerStatuses[String(index + 1)] = 'generating';
          renderMovieBible();
          state.currentJobId = null;
          state.status = 'generating_scenes';
          persist();
        }
        async function inspectScene(index, entry) {
          const data = await api(`/api/jobs/${encodeURIComponent(entry.jobId)}`);
          if (data.status === 'completed' && data.videoUrl) {
            if (!state.completedScenes.some(clip => Number(clip.number) === index + 1)) {
              state.completedScenes.push({ number: index + 1, title: entry.title || state.plan.scenes[index].title, videoUrl: data.videoUrl, prompt: entry.prompt || buildScenePrompt(state.plan.scenes[index], index), seconds });
            }
            delete state.inFlightJobs[String(index)];
            state.workerStatuses[String(index + 1)] = 'completed';
            return null;
          }
          if (data.status === 'failed' || data.status === 'cancelled') {
            delete state.inFlightJobs[String(index)];
            state.workerStatuses[String(index + 1)] = 'failed — ready to retry';
            return `Scene ${index + 1} failed: ${data.error || 'The provider did not complete this scene.'}`;
          }
          entry.status = data.status || entry.status || 'processing';
          entry.retryAfterMs = Number(data.retryAfterMs) || 0;
          state.inFlightJobs[String(index)] = entry;
          return null;
        }

        if (state.currentJobId && !Object.keys(state.inFlightJobs).length) {
          const legacyIndex = Math.max(0, Math.min(total - 1, state.currentSceneNumber ? Number(state.currentSceneNumber) - 1 : Number(state.nextSceneIndex) || 0));
          state.inFlightJobs[String(legacyIndex)] = { jobId: state.currentJobId, prompt: state.currentPrompt || '', title: state.plan.scenes[legacyIndex].title, submittedAt: new Date().toISOString(), status: 'generating' };
          state.currentJobId = null;
          persist();
        }

        while (state.completedScenes.length < total) {
          if (Date.now() >= deadline) {
            state.status = 'paused';
            persist();
            const paused = new Error('Monitoring paused after 45 minutes. Every active job ID and completed scene remains saved. Press RESUME STORY GENERATION to reconnect without deliberately duplicating submitted jobs.');
            paused.monitoringPaused = true;
            throw paused;
          }

          const availableSlots = Math.max(0, workerLimit - activeEntries().length);
          const pending = nextPendingScenes().slice(0, availableSlots);
          if (pending.length) {
            setStatus(`Master Supervisor is assigning ${pending.length} scene(s) to the video worker pool…`, 'working');
            const submissions = await Promise.allSettled(pending.map(index => submitScene(index)));
            const submitErrors = submissions.filter(item => item.status === 'rejected').map(item => item.reason?.message || 'A scene could not be submitted.');
            if (submitErrors.length) {
              state.lastError = submitErrors.join(' ');
              persist();
              throw new Error(`${submitErrors.join(' ')} Submitted scenes remain saved and will be resumed safely.`);
            }
          }

          const entries = activeEntries();
          if (!entries.length && !nextPendingScenes().length) break;
          const pollResults = await Promise.all(entries.map(async ([key, entry]) => ({
            index: Number(key),
            error: await inspectScene(Number(key), entry)
          })));
          const failures = pollResults.map(result => result.error).filter(Boolean);
          syncNextSceneIndex();
          persist();
          renderGallery();
          renderMovieBible();
          const completed = state.completedScenes.length;
          const active = activeEntries().length;
          const progress = ((completed + (active ? 0.35 * active : 0)) / total) * 100;
          setProgress(progress);
          if (failures.length) {
            state.status = 'scene_failed_retry_ready';
            state.lastError = failures.join(' ');
            persist();
            throw new Error(`${failures.join(' ')} Other running scenes remain saved. Press RESUME / RETRY to continue.`);
          }
          if (completed >= total) break;
          setStatus(`Master Supervisor monitoring production: ${completed}/${total} scenes complete · ${active} video worker(s) active.`, 'working');
          await wait(POLL_INTERVAL_MS);
        }
        syncNextSceneIndex();
        state.status = 'completed';
        state.currentJobId = null;
        state.inFlightJobs = {};
        state.lastError = null;
        persist();
        renderGallery();
        setProgress(100);
        setStatus(`All ${total} scene clips have been generated. They are available individually below.`, 'success');
      } catch (error) {
        setStatus(error.message || 'Story generation stopped. Your completed scenes and current job are saved.', 'error');
        state.lastError = error.message || 'Generation stopped.';
        persist();
        renderGallery();
      } finally {
        busy = false;
        button.disabled = false;
        button.textContent = state.status === 'completed' ? 'GENERATE ANOTHER VERSION' : Object.keys(state.inFlightJobs || {}).length ? 'RESUME STORY GENERATION' : state.nextSceneIndex ? 'RETRY / CONTINUE STORY' : 'GENERATE STORY VIDEO';
      }
    }

    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopImmediatePropagation();
      void runBatch();
    }, true);

    if (state.plan) renderMovieBible();
    if (state.completedScenes.length) renderGallery();
    if (state.status === 'completed') {
      setProgress(100);
      setStatus(`All ${total} scene clips were generated.`, 'success');
      button.textContent = 'GENERATE ANOTHER VERSION';
    } else if (Object.keys(state.inFlightJobs || {}).length || state.currentJobId || state.nextSceneIndex > 0 || state.plan) {
      setProgress((state.completedScenes.length / total) * 100);
      setStatus(`Saved story progress: ${state.completedScenes.length} of ${total} scene clips completed. Press RESUME STORY GENERATION to continue.`, 'info');
      button.textContent = Object.keys(state.inFlightJobs || {}).length ? 'RESUME STORY GENERATION' : 'RETRY / CONTINUE STORY';
    } else {
      setStatus(`Ready to plan ${total} scenes. Character continuity is ${config.continuityLock ? 'locked' : 'not locked'}.`, 'info');
      button.textContent = 'GENERATE STORY VIDEO';
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    initStudio();
    initProduction();
  });
  if (document.readyState !== 'loading') {
    initStudio();
    initProduction();
  }
})();
