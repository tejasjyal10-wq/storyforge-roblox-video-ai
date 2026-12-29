'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const MARKER = 'STORYFORGE_AUTOMATIC_MP4_V1';
const INSTALLER = 'apply-storyforge-unlimited-mp4-v1.js';

function replaceOnce(source, before, after, label) {
  const first = source.indexOf(before);
  if (first < 0) throw new Error(`MP4 repair could not locate ${label}. No files were changed.`);
  if (source.indexOf(before, first + before.length) >= 0) throw new Error(`MP4 repair found multiple ${label} anchors. No files were changed.`);
  return source.slice(0, first) + after + source.slice(first + before.length);
}

function patchServer(source) {
  if (source.includes(MARKER)) {
    const legacyLimit = "const generationLimitSetting = Number.parseInt(process.env.STORYFORGE_GENERATION_LIMIT ?? '3', 10);\nconst GENERATION_LIMIT = Number.isFinite(generationLimitSetting) && generationLimitSetting >= 0 ? generationLimitSetting : 3; // 0 disables StoryForge's own hourly cap; provider quotas still apply.";
    const repairedLimit = "const generationLimitSetting = Number.parseInt(process.env.STORYFORGE_GENERATION_LIMIT ?? '12', 10);\nconst GENERATION_LIMIT = Number.isFinite(generationLimitSetting) && generationLimitSetting >= 0 ? generationLimitSetting : 12; // 0 disables StoryForge's own hourly cap; Agnes quotas still apply.";
    return source.includes(legacyLimit)
      ? replaceOnce(source, legacyLimit, repairedLimit, 'legacy installed generation cap')
      : source;
  }
  let result = source;
  result = replaceOnce(
    result,
    "const crypto = require('crypto');",
    "const crypto = require('crypto');\nconst { createVideoMerger } = require('./core/storyforge-video-merger'); // " + MARKER,
    'server imports'
  );
  const generationLimitAnchors = [
    'const GENERATION_LIMIT = 3;',
    'const GENERATION_LIMIT = 12; // Up to 10 scene clips plus room for retries/new standalone clips per hour.'
  ];
  const matchingGenerationLimits = generationLimitAnchors.filter(anchor => result.includes(anchor));
  if (matchingGenerationLimits.length !== 1) {
    throw new Error('MP4 repair expected exactly one supported generation-limit declaration (3 or 12). No files were changed.');
  }
  result = replaceOnce(
    result,
    matchingGenerationLimits[0],
    "const generationLimitSetting = Number.parseInt(process.env.STORYFORGE_GENERATION_LIMIT ?? '12', 10);\nconst GENERATION_LIMIT = Number.isFinite(generationLimitSetting) && generationLimitSetting >= 0 ? generationLimitSetting : 12; // 0 disables StoryForge's own hourly cap; Agnes quotas still apply.",
    'generation limit setting'
  );
  result = replaceOnce(
    result,
    '  if (recent.length >= GENERATION_LIMIT) {',
    '  if (GENERATION_LIMIT > 0 && recent.length >= GENERATION_LIMIT) {',
    'hourly generation-limit check'
  );

  const routes = String.raw`// ${MARKER}: server-side MP4 assembly for completed StoryForge scene jobs.
const videoMerger = createVideoMerger({ jobs, loadJob: loadPersistedJob, maxClips: 10 });
app.post('/api/videos/merge', async (req, res) => {
  try {
    const merge = await videoMerger.start(req.body?.jobIds);
    return res.status(202).json(merge);
  } catch (error) {
    return res.status(400).json({ error: error.message || 'The completed scene clips could not be combined.' });
  }
});
app.get('/api/merges/:mergeId', (req, res) => {
  const merge = videoMerger.get(req.params.mergeId);
  if (!merge) return res.status(404).json({ error: 'MP4 merge job not found. It may have expired after a server restart or cleanup.' });
  return res.json(merge);
});
app.get('/api/merges/:mergeId/download', (req, res) => {
  const filePath = videoMerger.getDownloadPath(req.params.mergeId);
  if (!filePath) return res.status(404).json({ error: 'The merged MP4 is not available. It may still be processing or may have expired.' });
  return res.download(filePath, 'storyforge-complete-movie.mp4');
});
app.get('/api/merges/:mergeId/video', (req, res) => {
  const filePath = videoMerger.getDownloadPath(req.params.mergeId);
  if (!filePath) return res.status(404).json({ error: 'The merged MP4 is not available. It may still be processing or may have expired.' });
  res.type('video/mp4');
  res.setHeader('Content-Disposition', 'inline; filename=storyforge-complete-movie.mp4');
  return res.sendFile(filePath);
});

app.get('/api/videos/:videoKey/review',`;
  result = replaceOnce(result, "app.get('/api/videos/:videoKey/review',", routes, 'video review route insertion point');
  result = replaceOnce(
    result,
    '  scheduleRetryTimer, scheduleProviderPoll, retryTimers, providerPollTimers\n};',
    '  scheduleRetryTimer, scheduleProviderPoll, retryTimers, providerPollTimers, videoMerger\n};',
    'server exports'
  );
  new vm.Script(result, { filename: 'server.js' });
  return result;
}

function buildMergeHelper() {
  return String.raw`    async function ensureMergedOutput() {
      if (mergeBusy) return null;
      mergeBusy = true;
      try {
        const clips = [...(state.completedScenes || [])].sort((a, b) => Number(a.number) - Number(b.number));
        if (clips.length !== total || clips.some(clip => !clip.jobId)) {
          throw new Error('The MP4 merge needs a saved StoryForge job ID for every scene. Generate the scenes again after installing this repair to enable automatic merging.');
        }

        function clearExpiredMerge() {
          state.mergeJobId = null;
          state.mergedVideoUrl = null;
          state.mergedDownloadUrl = null;
          state.mergeStatus = 'expired';
          persist();
        }

        async function startMerge() {
          const created = await api('/api/videos/merge', {
            method: 'POST',
            body: JSON.stringify({ jobIds: clips.map(clip => clip.jobId) })
          });
          if (!created.mergeId) throw new Error('The server did not return an MP4 merge job ID.');
          state.mergeJobId = created.mergeId;
          state.mergeStatus = created.status || 'processing';
          persist();
          return created;
        }

        let merge = null;
        let restartedExpiredMerge = false;
        if (state.mergeJobId) {
          try {
            merge = await api('/api/merges/' + encodeURIComponent(state.mergeJobId));
          } catch (error) {
            if (!/\b404\b|not found|expired|not available/i.test(String(error.message || error))) throw error;
            clearExpiredMerge();
            restartedExpiredMerge = true;
          }
        } else if (state.mergedVideoUrl || state.mergedDownloadUrl) {
          // The URL may have survived in localStorage after Render recycled its temporary files.
          const savedUrl = state.mergedVideoUrl || state.mergedDownloadUrl;
          let stillAvailable = false;
          try {
            const parsed = new URL(savedUrl, window.location.href);
            if (parsed.origin === window.location.origin) {
              const response = await fetch(parsed.href, { method: 'HEAD' });
              stillAvailable = response.ok;
              if (stillAvailable) return savedUrl;
            }
          } catch {}
          if (!stillAvailable) clearExpiredMerge();
        }

        if (!merge) merge = await startMerge();
        const deadline = Date.now() + 8 * 60 * 1000;
        while (Date.now() < deadline) {
          if (merge.status === 'completed' && merge.downloadUrl) {
            state.mergedVideoUrl = merge.videoUrl || merge.downloadUrl;
            state.mergedDownloadUrl = merge.downloadUrl || merge.videoUrl;
            state.mergeStatus = 'completed';
            persist();
            renderGallery();
            return state.mergedVideoUrl;
          }
          if (merge.status === 'failed') throw new Error(merge.error || 'The MP4 merge failed. Your individual scene clips are still available.');
          await wait(4000);
          try {
            merge = await api('/api/merges/' + encodeURIComponent(state.mergeJobId));
          } catch (error) {
            if (!restartedExpiredMerge && /\b404\b|not found|expired|not available/i.test(String(error.message || error))) {
              clearExpiredMerge();
              restartedExpiredMerge = true;
              merge = await startMerge();
              continue;
            }
            throw error;
          }
          state.mergeStatus = merge.status || 'processing';
          persist();
        }
        throw new Error('MP4 assembly is taking longer than expected. Your scene clips are saved; press RESUME STORY GENERATION to check the merge again.');
      } finally {
        mergeBusy = false;
      }
    }

`;
}

function replaceBetween(source, startAnchor, endAnchor, replacement, label) {
  const start = source.indexOf(startAnchor);
  if (start < 0) throw new Error(`MP4 repair could not locate ${label}. No files were changed.`);
  if (source.indexOf(startAnchor, start + startAnchor.length) >= 0) throw new Error(`MP4 repair found multiple ${label} start anchors. No files were changed.`);
  const end = source.indexOf(endAnchor, start + startAnchor.length);
  if (end < 0) throw new Error(`MP4 repair could not locate the end of ${label}. No files were changed.`);
  return source.slice(0, start) + replacement + source.slice(end);
}

function upgradePatchedFrontend(source) {
  let result = source;
  if (!result.includes('restartedExpiredMerge')) {
    result = replaceBetween(result, '    async function ensureMergedOutput() {', '\n    async function createPlan() {', buildMergeHelper(), 'saved MP4 merge recovery helper');
  }
  const oldReloadCheck = 'if (state.completedScenes.length === total && !state.mergedVideoUrl && state.completedScenes.every(clip => clip.jobId)) {';
  const newReloadCheck = 'if (state.completedScenes.length === total && state.completedScenes.every(clip => clip.jobId)) {';
  if (result.includes(oldReloadCheck)) result = replaceOnce(result, oldReloadCheck, newReloadCheck, 'saved merge recovery reload check');
  new vm.Script(result, { filename: 'public/storyforge-continuity.js' });
  return result;
}

function patchFrontend(source) {
  if (source.includes(MARKER)) return upgradePatchedFrontend(source);
  let result = source;
  result = replaceOnce(
    result,
    "'use strict';",
    "'use strict';\n// " + MARKER,
    'frontend marker'
  );
  result = replaceOnce(
    result,
    "gallery.innerHTML = `<h2 style=\"margin-top:0\">Generated Scene Clips (${state.completedScenes.length}/${total})</h2><p style=\"opacity:.75\">Each scene is a separate video clip. This release does not yet stitch the clips into one MP4.</p>`;",
    "gallery.innerHTML = `<h2 style=\"margin-top:0\">Generated Scene Clips (${state.completedScenes.length}/${total})</h2><p style=\"opacity:.75\">When all scenes finish, StoryForge automatically combines them into one downloadable MP4 movie.</p>`;",
    'scene gallery merge message'
  );
  result = replaceOnce(
    result,
    '      if (state.completedScenes.length && mainVideo && state.completedScenes[0]?.videoUrl) {\n        mainVideo.src = state.completedScenes[0].videoUrl;',
    `      if (state.mergedVideoUrl) {
        const movieCard = document.createElement('article');
        movieCard.style.cssText = 'margin:16px 0;padding:14px;border:1px solid #6a8dba;border-radius:12px;background:#17263a';
        const movieHeading = document.createElement('h3');
        movieHeading.textContent = 'Complete Movie — MP4';
        const moviePlayer = document.createElement('video');
        moviePlayer.controls = true;
        moviePlayer.playsInline = true;
        moviePlayer.src = state.mergedVideoUrl;
        moviePlayer.style.cssText = 'width:100%;max-height:420px;background:#000;border-radius:8px';
        const movieLink = document.createElement('a');
        movieLink.href = state.mergedDownloadUrl || state.mergedVideoUrl;
        movieLink.download = 'storyforge-complete-movie.mp4';
        movieLink.textContent = '↓ Download complete movie (MP4)';
        movieLink.style.cssText = 'display:inline-block;margin-top:12px;color:#b6d7ff;font-weight:700';
        movieCard.append(movieHeading, moviePlayer, movieLink);
        gallery.prepend(movieCard);
        window.dispatchEvent(new CustomEvent('storyforge:merged-video-ready', { detail: { videoUrl: state.mergedVideoUrl, downloadUrl: state.mergedDownloadUrl || state.mergedVideoUrl } }));
      }
      if (state.completedScenes.length && mainVideo && (state.mergedVideoUrl || state.completedScenes[0]?.videoUrl)) {
        mainVideo.src = state.mergedVideoUrl || state.completedScenes[0].videoUrl;`,
    'merged movie gallery player'
  );
  result = replaceOnce(
    result,
    "              state.completedScenes.push({ number: index + 1, title: entry.title || state.plan.scenes[index].title, videoUrl: data.videoUrl, prompt: entry.prompt || buildScenePrompt(state.plan.scenes[index], index), seconds });",
    "              state.completedScenes.push({ number: index + 1, title: entry.title || state.plan.scenes[index].title, videoUrl: data.videoUrl, jobId: entry.jobId, prompt: entry.prompt || buildScenePrompt(state.plan.scenes[index], index), seconds });",
    'completed scene job ID persistence'
  );
  result = replaceOnce(
    result,
    '    let busy = false;',
    '    let busy = false;\n    let mergeBusy = false;',
    'merge concurrency state'
  );

  const mergeHelper = buildMergeHelper();
  result = replaceOnce(result, '    async function createPlan() {', mergeHelper + '    async function createPlan() {', 'automatic merge helper insertion point');
  result = replaceOnce(
    result,
    '        syncNextSceneIndex();\n        state.status = \'completed\';',
    '        syncNextSceneIndex();\n        state.status = \'merging\';\n        persist();\n        renderGallery();\n        await ensureMergedOutput();\n        state.status = \'completed\';',
    'automatic MP4 merge after final scene'
  );
  result = replaceOnce(
    result,
    '        setStatus(`All ${total} scene clips have been generated. They are available individually below.`, \'success\');',
    '        setStatus(`All ${total} scenes are ready and have been combined into one MP4 movie.`, \'success\');',
    'completion status message'
  );
  result = replaceOnce(
    result,
    '    if (state.plan) renderMovieBible();\n    if (state.completedScenes.length) renderGallery();',
    `    if (state.plan) renderMovieBible();
    if (state.completedScenes.length) renderGallery();
    if (state.completedScenes.length === total && state.completedScenes.every(clip => clip.jobId)) {
      setStatus('Your scene clips are saved. StoryForge is checking the automatic MP4 merge…', 'working');
      void ensureMergedOutput().then(() => {
        state.status = 'completed';
        persist();
        setStatus('Your complete movie is ready as one MP4 file.', 'success');
      }).catch(error => setStatus(error.message || 'The MP4 merge could not be completed. Individual clips remain available.', 'error'));
    }`,
    'automatic merge recovery on page reload'
  );
  new vm.Script(result, { filename: 'public/storyforge-continuity.js' });
  return result;
}

function patchProduction(source) {
  if (source.includes(MARKER)) return source;
  let result = source;
  result = replaceOnce(
    result,
    "'use strict';",
    "'use strict';\n// " + MARKER,
    'production page marker'
  );
  const listener = String.raw`  window.addEventListener('storyforge:merged-video-ready', event => {
    const detail = event.detail || {};
    try {
      const videoUrl = new URL(detail.videoUrl || '', window.location.href);
      const downloadUrl = new URL(detail.downloadUrl || detail.videoUrl || '', window.location.href);
      if (!['https:', 'http:'].includes(videoUrl.protocol) || !['https:', 'http:'].includes(downloadUrl.protocol)) return;
      if (video) {
        video.src = videoUrl.href;
        video.style.display = 'block';
        video.load();
      }
      latestVideoUrl = downloadUrl.href;
      if (downloadBtn) downloadBtn.disabled = false;
      if (placeholder) placeholder.style.display = 'none';
      if (feedbackSection) feedbackSection.hidden = false;
      if (improvementsSection) improvementsSection.hidden = false;
      setStatus('Your complete multi-scene movie is ready in MP4 format. Play it below or download it.', 'success');
    } catch {}
  });

  if (generateBtn) generateBtn.addEventListener('click', startGeneration);`;
  result = replaceOnce(
    result,
    "  if (generateBtn) generateBtn.addEventListener('click', startGeneration);",
    listener,
    'production generation button listener'
  );
  new vm.Script(result, { filename: 'public/production.js' });
  return result;
}

function patchPackageJson(source) {
  const pkg = JSON.parse(source);
  pkg.dependencies = pkg.dependencies || {};
  pkg.dependencies['ffmpeg-static'] = '5.3.0';
  pkg.scripts = pkg.scripts || {};
  const markerCommand = `node ${INSTALLER}`;
  const start = String(pkg.scripts.start || '');
  const v6Command = 'node apply-storyforge-server-engine-v6.js && node server.js';
  const renderLauncherOwnsStartup = start.includes('node storyforge-render-start.js');
  // Render's launcher explicitly runs this MP4 installer in its ordered
  // startup list. Do not rewrite the launcher's package.json command.
  if (!start.includes(markerCommand) && !renderLauncherOwnsStartup) {
    if (!start.includes(v6Command)) throw new Error('MP4 repair could not find the Server Engine v6 startup command. No files were changed.');
    pkg.scripts.start = start.replace(v6Command, `node apply-storyforge-server-engine-v6.js && ${markerCommand} && node server.js`);
  }
  const test = String(pkg.scripts.test || '');
  if (test && !test.includes(markerCommand)) {
    if (!test.includes('node apply-storyforge-server-engine-v6.js')) throw new Error('MP4 repair could not find the Server Engine v6 test command. No files were changed.');
    pkg.scripts.test = `${test} && ${markerCommand}`;
  }
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function atomicWrite(file, content) {
  const temporary = `${file}.mp4-repair.tmp`;
  fs.writeFileSync(temporary, content, 'utf8');
  fs.renameSync(temporary, file);
}

function applyStoryForgeUnlimitedMp4Repair(root = ROOT) {
  const serverFile = path.join(root, 'server.js');
  const frontendFile = path.join(root, 'public', 'storyforge-continuity.js');
  const productionFile = path.join(root, 'public', 'production.js');
  const packageFile = path.join(root, 'package.json');
  const mergerFile = path.join(root, 'core', 'storyforge-video-merger.js');
  for (const file of [serverFile, frontendFile, productionFile, packageFile, mergerFile]) {
    if (!fs.existsSync(file)) throw new Error(`MP4 repair requires ${path.relative(root, file)}. No files were changed.`);
  }
  const before = {
    server: fs.readFileSync(serverFile, 'utf8'),
    frontend: fs.readFileSync(frontendFile, 'utf8'),
    production: fs.readFileSync(productionFile, 'utf8'),
    pkg: fs.readFileSync(packageFile, 'utf8')
  };
  const after = {
    server: patchServer(before.server),
    frontend: patchFrontend(before.frontend),
    production: patchProduction(before.production),
    pkg: patchPackageJson(before.pkg)
  };
  new vm.Script(after.server, { filename: 'server.js' });
  new vm.Script(after.frontend, { filename: 'public/storyforge-continuity.js' });
  new vm.Script(after.production, { filename: 'public/production.js' });
  JSON.parse(after.pkg);
  atomicWrite(serverFile, after.server);
  atomicWrite(frontendFile, after.frontend);
  atomicWrite(productionFile, after.production);
  atomicWrite(packageFile, after.pkg);
  return {
    serverChanged: before.server !== after.server,
    frontendChanged: before.frontend !== after.frontend,
    productionChanged: before.production !== after.production,
    packageChanged: before.pkg !== after.pkg
  };
}

if (require.main === module) {
  try {
    const result = applyStoryForgeUnlimitedMp4Repair();
    console.log(result.serverChanged || result.frontendChanged || result.productionChanged || result.packageChanged
      ? '[StoryForge] Unlimited MP4 repair v1 applied.'
      : '[StoryForge] Unlimited MP4 repair v1 is already installed.');
  } catch (error) {
    console.error('[StoryForge] Unlimited MP4 repair v1 stopped safely: ' + error.message);
    process.exitCode = 1;
  }
}

module.exports = { MARKER, replaceOnce, patchServer, patchFrontend, patchProduction, patchPackageJson, applyStoryForgeUnlimitedMp4Repair };
