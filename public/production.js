'use strict';

(() => {
  const video = document.getElementById('productionVideo');
  const placeholder = document.getElementById('videoPlaceholder');
  const percent = document.getElementById('progressPercentage');
  const fill = document.getElementById('progressFill');
  const status = document.getElementById('generationStatus');
  const generateBtn = document.getElementById('generateVideoBtn');
  const downloadBtn = document.getElementById('downloadVideoBtn');
  const promptBox = document.getElementById('generationPrompt');
  const feedbackSection = document.getElementById('feedbackSection');
  const improvementsSection = document.getElementById('improvementsSection');
  const feedbackInput = document.getElementById('feedbackInput');
  const improvementsInput = document.getElementById('improvementsInput');

  const CONFIG_KEY = 'storyforge_config';
  const LAST_JOB_KEY = 'storyforge_last_job';
  const LAST_JOB_STORY_KEY = 'storyforge_last_job_story_id';
  const MONITOR_WINDOW_MS = 45 * 60 * 1000;
  const POLL_INTERVAL_MS = 10000;
  let currentJobId = null;
  let polling = false;
  let latestVideoUrl = '';

  function setProgress(value) {
    const safe = Math.max(0, Math.min(100, Number(value) || 0));
    if (percent) percent.textContent = `${Math.round(safe)}%`;
    if (fill) fill.style.width = `${safe}%`;
  }

  function setStatus(message, kind = 'info') {
    if (!status) return;
    status.textContent = message;
    status.dataset.kind = kind;
  }

  function loadConfig() {
    try {
      const raw = sessionStorage.getItem(CONFIG_KEY);
      if (!raw) return null;
      const config = JSON.parse(raw);
      return config && typeof config === 'object' ? config : null;
    } catch {
      return null;
    }
  }

  function getClipSeconds(config) {
    const selected = Number(config && config.duration);
    return [4, 8, 12].includes(selected) ? selected : 8;
  }

  function clearSavedJob() {
    try {
      sessionStorage.removeItem(LAST_JOB_KEY);
      sessionStorage.removeItem(LAST_JOB_STORY_KEY);
    } catch {}
    currentJobId = null;
  }

  function getSavedJobForStory(config) {
    try {
      const savedJob = sessionStorage.getItem(LAST_JOB_KEY);
      const savedStoryId = sessionStorage.getItem(LAST_JOB_STORY_KEY);
      return savedJob && savedStoryId === String(config && config.id || '') ? savedJob : null;
    } catch {
      return null;
    }
  }

  function buildPrompt(config) {
    const idea = String(config.storyIdea || '').trim();
    const genres = Array.isArray(config.genres)
      ? config.genres.filter(Boolean).join(', ')
      : String(config.mainGenre || 'Adventure');
    const style = String(config.visualStyle || 'Roblox Cinematic');
    const characterMode = String(config.characterMode || 'automatic');
    const audio = config.audio || {};
    const audioNotes = [
      audio.backgroundMusic ? 'Include fitting background music.' : 'Do not add background music.',
      audio.soundEffects ? 'Include appropriate environmental and action sound effects.' : 'Avoid sound effects.',
      audio.voiceNarration ? 'Use voice narration where it fits.' : 'No voice narration.',
      audio.characterDialogue ? 'Use natural character dialogue if appropriate.' : 'No character dialogue.'
    ].join(' ');

    return [
      'Create a single cinematic video clip based on the following story concept.',
      `Story: ${idea}`,
      `Genre: ${genres}`,
      `Visual style: ${style}`,
      `Character direction: ${characterMode === 'library'
        ? 'Use the selected saved character style if available; otherwise use characters appropriate to the story.'
        : characterMode === 'new'
          ? 'Create new characters appropriate to the story.'
          : 'Cast characters automatically based on the story.'}`,
      audioNotes,
      'Use coherent visual continuity, clear subject movement, cinematic composition, and a beginning-to-end moment. Do not add captions, logos, or watermarks unless explicitly requested.'
    ].join('\n\n');
  }

  async function checkHealth() {
    const response = await fetch('/api/health', { headers: { Accept: 'application/json' } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.error || `Health check failed (${response.status})`);
    if (data.database?.configured && !data.database.connected) {
      throw new Error('PostgreSQL is configured but not connected. StoryForge cannot safely start a generation until the database connection is restored.');
    }
    if (!data.providerConfigured) {
      throw new Error('The video provider is not configured on the server. Add AGNES_API_KEY in the hosting environment before generating.');
    }
    if (data.database?.connected) setStatus('PostgreSQL connection verified. Checking the video provider…', 'working');
    return data;
  }

  async function requestGeneration(prompt, seconds) {
    const response = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ prompt, seconds, aspect_ratio: '16:9' })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Generation request failed (${response.status})`);
    if (!data.jobId) throw new Error('Backend did not return a generation job ID.');
    return data;
  }

  async function pollJob(jobId) {
    const deadline = Date.now() + MONITOR_WINDOW_MS;
    let check = 0;

    while (polling && Date.now() < deadline) {
      check += 1;
      setStatus(`Video generation is running… status check ${check}.`, 'working');
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
        headers: { Accept: 'application/json' }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Status check failed (${response.status})`);

      if (data.status === 'completed' && data.videoUrl) {
        showVideo(data.videoUrl);
        setProgress(100);
        setStatus('Video generated successfully. Play it below or download it.', 'success');
        return;
      }
      if (data.status === 'failed' || data.status === 'cancelled') {
        clearSavedJob();
        throw new Error(data.error || 'Video generation failed.');
      }
      if (data.status === 'retry_wait' && data.retryAfterMs > 0) {
        const remainingMs = Math.max(0, deadline - Date.now());
        const waitMs = Math.min(Number(data.retryAfterMs) || 0, remainingMs);
        setStatus(`Agnes is busy. StoryForge will retry automatically in about ${Math.ceil(waitMs / 1000)} seconds.`, 'working');
        if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
        continue;
      }

      const backendProgress = Number(data.progress);
      setProgress(Number.isFinite(backendProgress) && backendProgress > 0
        ? backendProgress
        : Math.min(92, 8 + check * 2));
      await new Promise(resolve => setTimeout(resolve, Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()))));
    }

    if (!polling) return;
    throw new Error(`StoryForge stopped checking after 45 minutes. Your job ID is ${jobId}; it remains saved. Tap “CHECK GENERATION STATUS” to reconnect without submitting a duplicate request.`);
  }

  function showVideo(url) {
    let parsed;
    try { parsed = new URL(url, window.location.href); } catch { throw new Error('The provider returned an invalid video URL.'); }
    if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('The provider returned an unsupported video URL.');
    latestVideoUrl = parsed.href;
    if (video) {
      video.src = latestVideoUrl;
      video.style.display = 'block';
      video.load();
    }
    if (placeholder) placeholder.style.display = 'none';
    if (downloadBtn) downloadBtn.disabled = false;
    if (feedbackSection) feedbackSection.hidden = false;
    if (improvementsSection) improvementsSection.hidden = false;
  }

  function disableGenerate(disabled) {
    if (!generateBtn) return;
    generateBtn.disabled = disabled;
    const config = loadConfig();
    const hasSavedJob = Boolean(config && getSavedJobForStory(config));
    generateBtn.textContent = disabled
      ? 'GENERATING VIDEO…'
      : hasSavedJob ? 'CHECK GENERATION STATUS' : 'GENERATE VIDEO';
  }

  async function monitorExistingJob(jobId) {
    if (!jobId || polling) return;
    currentJobId = jobId;
    polling = true;
    disableGenerate(true);
    setProgress(15);
    setStatus('Reconnecting to your saved generation job…', 'working');
    if (placeholder) placeholder.style.display = 'flex';
    try {
      await pollJob(jobId);
    } catch (error) {
      setStatus(error.message || 'Could not resume this generation job.', 'error');
      if (placeholder) {
        placeholder.style.display = 'flex';
        const heading = placeholder.querySelector('h2');
        if (heading) heading.textContent = 'Generation status is waiting to be resumed';
      }
    } finally {
      polling = false;
      disableGenerate(false);
    }
  }

  async function startGeneration() {
    if (polling) return;
    const config = loadConfig();
    if (!config || !String(config.storyIdea || '').trim()) {
      setStatus('No story found. Return to Studio and submit your story first.', 'error');
      return;
    }

    // Reconnect to a saved job before creating another one. This prevents duplicate provider submissions.
    const savedJob = getSavedJobForStory(config);
    if (savedJob) {
      await monitorExistingJob(savedJob);
      return;
    }

    const prompt = buildPrompt(config);
    const seconds = getClipSeconds(config);
    if (promptBox) promptBox.value = prompt;
    polling = true;
    disableGenerate(true);
    setProgress(5);
    setStatus('Checking video provider configuration…', 'working');
    if (placeholder) placeholder.style.display = 'flex';
    if (video) video.style.display = 'none';

    try {
      await checkHealth();
      setProgress(10);
      setStatus(`Submitting your ${seconds}-second clip to the video provider…`, 'working');
      const job = await requestGeneration(prompt, seconds);
      currentJobId = job.jobId;
      try {
        sessionStorage.setItem(LAST_JOB_KEY, currentJobId);
        sessionStorage.setItem(LAST_JOB_STORY_KEY, String(config.id || ''));
      } catch {}
      setProgress(15);
      await pollJob(currentJobId);
    } catch (error) {
      setStatus(error.message || 'Something went wrong during video generation.', 'error');
      if (placeholder) {
        placeholder.style.display = 'flex';
        const heading = placeholder.querySelector('h2');
        if (heading) heading.textContent = 'Video generation did not finish';
      }
    } finally {
      polling = false;
      disableGenerate(false);
    }
  }

  if (generateBtn) generateBtn.addEventListener('click', startGeneration);
  if (downloadBtn) {
    downloadBtn.disabled = true;
    downloadBtn.addEventListener('click', () => {
      if (!latestVideoUrl) return;
      const link = document.createElement('a');
      link.href = latestVideoUrl;
      link.download = 'StoryForge_Video.mp4';
      link.target = '_blank';
      link.rel = 'noopener';
      link.click();
    });
  }

  const currentConfig = loadConfig();
  const storyId = (currentConfig && currentConfig.id) || 'default';
  const notesKey = `storyforge_production_notes_${storyId}`;
  function loadNotes() {
    try {
      const notes = JSON.parse(localStorage.getItem(notesKey) || '{}');
      if (feedbackInput) feedbackInput.value = notes.feedback || '';
      if (improvementsInput) improvementsInput.value = notes.improvements || '';
    } catch {}
  }
  function saveNotes() {
    try {
      localStorage.setItem(notesKey, JSON.stringify({
        feedback: feedbackInput ? feedbackInput.value : '',
        improvements: improvementsInput ? improvementsInput.value : '',
        updatedAt: new Date().toISOString()
      }));
    } catch {}
  }
  if (feedbackInput) feedbackInput.addEventListener('input', saveNotes);
  if (improvementsInput) improvementsInput.addEventListener('input', saveNotes);
  loadNotes();

  let savedJob = null;
  let savedStoryId = null;
  try {
    savedJob = sessionStorage.getItem(LAST_JOB_KEY);
    savedStoryId = sessionStorage.getItem(LAST_JOB_STORY_KEY);
  } catch {}
  if (savedJob && currentConfig && savedStoryId === String(currentConfig.id || '')) {
    void monitorExistingJob(savedJob);
  } else {
    if (savedJob && savedStoryId !== String(currentConfig?.id || '')) clearSavedJob();
    setStatus(
      savedJob && !currentConfig
        ? `Last job ID: ${savedJob}. Return to the matching story in Studio to resume it.`
        : 'Your story is ready. Press Generate Video to send it to the provider.',
      'info'
    );
  }
})();
