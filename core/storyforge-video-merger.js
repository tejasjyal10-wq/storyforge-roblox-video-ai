'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const ffmpegPath = require('ffmpeg-static');

const execFileAsync = promisify(execFile);
const MAX_CLIPS = 10;
const MAX_CLIP_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 250 * 1024 * 1024;
const RETENTION_MS = 60 * 60 * 1000;
const MERGE_TIMEOUT_MS = 8 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;

function safeId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(value);
}

function safeSnapshot(job) {
  return {
    mergeId: job.mergeId,
    status: job.status,
    clipCount: job.clipCount,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    expiresAt: job.expiresAt,
    videoUrl: job.status === 'completed' ? `/api/merges/${encodeURIComponent(job.mergeId)}/video` : null,
    downloadUrl: job.status === 'completed' ? `/api/merges/${encodeURIComponent(job.mergeId)}/download` : null,
    error: job.error || null
  };
}

function createVideoMerger({ jobs, loadJob, maxClips = MAX_CLIPS } = {}) {
  if (!(jobs instanceof Map)) throw new TypeError('createVideoMerger requires the StoryForge jobs Map.');
  if (typeof loadJob !== 'function') throw new TypeError('createVideoMerger requires a loadJob function.');

  const mergeJobs = new Map();

  async function findCompletedJobs(jobIds) {
    if (!Array.isArray(jobIds) || jobIds.length < 1 || jobIds.length > maxClips) {
      throw new Error(`Choose between 1 and ${maxClips} completed scene clips to combine.`);
    }
    const unique = new Set(jobIds);
    if (unique.size !== jobIds.length || jobIds.some(id => !safeId(id))) {
      throw new Error('The scene job list is invalid or contains duplicates.');
    }
    const result = [];
    for (const jobId of jobIds) {
      let job = jobs.get(jobId);
      if (!job) job = await loadJob(jobId);
      if (!job || job.status !== 'completed' || !job.videoUrl) {
        throw new Error(`Scene job ${jobId} is not completed yet. Finish every scene before combining the movie.`);
      }
      let url;
      try { url = new URL(job.videoUrl); } catch { throw new Error(`Scene job ${jobId} does not have a valid video URL.`); }
      if (url.protocol !== 'https:') throw new Error(`Scene job ${jobId} returned a non-HTTPS video URL; it cannot be downloaded safely.`);
      result.push({ jobId, videoUrl: url.toString() });
    }
    return result;
  }

  async function downloadClip(url, destination, remainingTotalBytes) {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
    });
    if (!response.ok || !response.body) throw new Error(`A scene clip could not be downloaded (HTTP ${response.status}).`);
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > Math.min(MAX_CLIP_BYTES, remainingTotalBytes)) {
      throw new Error('The combined video is too large for this temporary Render merge (maximum 250 MB total).');
    }
    let received = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > MAX_CLIP_BYTES || received > remainingTotalBytes) {
          callback(new Error('The combined video is too large for this temporary Render merge (maximum 250 MB total).'));
          return;
        }
        callback(null, chunk);
      }
    });
    await pipeline(Readable.fromWeb(response.body), limiter, fs.createWriteStream(destination, { flags: 'wx' }));
    if (received < 1024) throw new Error('A downloaded scene clip was empty or too small to be a valid video.');
    return received;
  }

  async function runFfmpeg(listPath, outputPath) {
    if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
      throw new Error('FFmpeg is not available. Re-deploy after npm installs the ffmpeg-static dependency.');
    }
    const copyArgs = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'concat', '-safe', '0', '-i', listPath,
      '-c', 'copy', '-movflags', '+faststart', outputPath
    ];
    try {
      await execFileAsync(ffmpegPath, copyArgs, { timeout: MERGE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 });
    } catch (copyError) {
      // Re-encode as a compatibility fallback when clip timestamps/codecs are not copy-concatenable.
      const transcodeArgs = [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'concat', '-safe', '0', '-i', listPath,
        '-map', '0:v:0', '-map', '0:a?',
        '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outputPath
      ];
      try {
        await execFileAsync(ffmpegPath, transcodeArgs, { timeout: MERGE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 });
      } catch (transcodeError) {
        const detail = String(transcodeError.stderr || copyError.stderr || transcodeError.message || copyError.message || '').slice(-900);
        throw new Error(`FFmpeg could not combine these clips. Make sure they are valid MP4 videos. ${detail}`);
      }
    }
    const stat = await fsp.stat(outputPath);
    if (!stat.isFile() || stat.size < 1024) throw new Error('FFmpeg finished without producing a valid MP4 file.');
  }

  async function build(job, clips) {
    let workDir;
    try {
      workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'storyforge-mp4-'));
      const listEntries = [];
      let totalBytes = 0;
      for (let index = 0; index < clips.length; index += 1) {
        const filename = `scene-${String(index + 1).padStart(2, '0')}.mp4`;
        const filePath = path.join(workDir, filename);
        const downloaded = await downloadClip(clips[index].videoUrl, filePath, MAX_TOTAL_BYTES - totalBytes);
        totalBytes += downloaded;
        listEntries.push(`file '${filePath}'`);
        job.updatedAt = Date.now();
        job.downloadedClips = index + 1;
      }
      const listPath = path.join(workDir, 'concat-list.txt');
      const outputPath = path.join(workDir, 'storyforge-complete-movie.mp4');
      await fsp.writeFile(listPath, `${listEntries.join('\n')}\n`, 'utf8');
      await runFfmpeg(listPath, outputPath);
      job.outputPath = outputPath;
      job.workDir = workDir;
      job.status = 'completed';
      job.completedAt = Date.now();
      job.expiresAt = job.completedAt + RETENTION_MS;
      job.updatedAt = job.completedAt;
      job.cleanupTimer = setTimeout(() => {
        fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
        mergeJobs.delete(job.mergeId);
      }, RETENTION_MS);
      job.cleanupTimer.unref?.();
    } catch (error) {
      job.status = 'failed';
      job.error = String(error?.message || error).slice(0, 1200);
      job.updatedAt = Date.now();
      if (workDir) await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function start(jobIds) {
    const clips = await findCompletedJobs(jobIds);
    const mergeId = `merge_${Date.now()}_${require('node:crypto').randomBytes(5).toString('hex')}`;
    const job = {
      mergeId,
      status: 'processing',
      clipCount: clips.length,
      downloadedClips: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      expiresAt: null,
      error: null,
      outputPath: null,
      workDir: null,
      cleanupTimer: null
    };
    mergeJobs.set(mergeId, job);
    void build(job, clips);
    return safeSnapshot(job);
  }

  function get(mergeId) {
    const job = mergeJobs.get(mergeId);
    return job ? safeSnapshot(job) : null;
  }

  function getDownloadPath(mergeId) {
    const job = mergeJobs.get(mergeId);
    return job && job.status === 'completed' && job.outputPath && fs.existsSync(job.outputPath)
      ? job.outputPath
      : null;
  }

  return { start, get, getDownloadPath, mergeJobs };
}

module.exports = { createVideoMerger, MAX_CLIPS, MAX_CLIP_BYTES, MAX_TOTAL_BYTES, RETENTION_MS };
