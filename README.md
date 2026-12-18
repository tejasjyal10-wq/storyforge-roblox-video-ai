# StoryForge Unlimited App Cap + Automatic MP4 Repair v1

This is a **patch-only add-on** for the existing `storyforge-roblox-video-ai` repository. It does not contain or replace the StoryForge application, and it does not include the earlier repair ZIP.

## What it adds

1. **Configurable StoryForge generation cap.** The existing per-IP hourly cap remains 3 by default. Set `STORYFORGE_GENERATION_LIMIT=0` in Render to turn off StoryForge's own hourly cap. A positive number sets the cap to that many requests per IP per rolling hour.
2. **Automatic MP4 assembly.** After all scenes in a new story batch finish, the backend downloads those finished clips and uses FFmpeg to combine them in scene order. The complete movie appears in the Production player and has a separate MP4 download link. The existing individual scene clips remain available.
3. **Merge recovery.** The browser saves the merge job ID and checks its status again after a page refresh while the Render process is still running.
4. **No new video provider.** Agnes remains the only video provider in this repair.

## Important limits

- `STORYFORGE_GENERATION_LIMIT=0` only removes StoryForge's own cap. It does **not** add Agnes credits, increase Agnes' free quota, remove Agnes rate limits, or guarantee unlimited generation. Only Agnes can change credits or provider-side quotas.
- StoryForge currently has no user login on the generation route. On a public website, anyone who can reach the route may be able to use the configured provider quota. Keep the default cap unless access to generation is restricted.
- MP4 assembly supports up to 10 clips, up to 100 MB per clip, and 250 MB total per merge.
- Merged files are stored temporarily on the Render instance and are cleaned up after about 1 hour. They are not permanent cloud storage; download the MP4 after it is ready. A Render restart or deploy can remove temporary files.
- Scene job IDs are saved by this repair for newly generated scenes. Previously completed batches created before this repair may not contain job IDs; regenerate those scenes after installing this patch to enable automatic merging.
- Combining clips uses Render CPU and temporary disk, but does not submit another Agnes video-generation request.

## Install

1. Download this ZIP.
2. Extract its contents into the **root of your existing StoryForge repository**, keeping the folders. Merge the included `core` and `tests` folders with the folders already in your repository. Do not delete or replace existing files.
3. Commit and push the added files to the same GitHub repository connected to Render.
4. Render should rebuild the service and install the added `ffmpeg-static` dependency. The startup script applies the repair after Server Engine v6.
5. In Render's Environment settings, optionally add `STORYFORGE_GENERATION_LIMIT=0` if you intentionally want to remove StoryForge's own hourly cap. Leave it unset to keep the default of 3 requests per IP per hour.

If Render's build fails while installing `ffmpeg-static`, the merge feature will not be available until that dependency installs successfully.

## Files in this patch

- `apply-storyforge-unlimited-mp4-v1.js` — idempotent startup installer. It updates the existing server, Production UI, frontend continuity workflow, and `package.json`.
- `core/storyforge-video-merger.js` — temporary download, FFmpeg concatenation, status, and download handling.
- `tests/storyforge-unlimited-mp4-installer.test.js` — focused tests for installer patching and idempotence.

## Verification performed

- JavaScript syntax checks passed for the installer and merger module.
- Four focused installer tests passed.
- The merge routine was also exercised locally with two generated test clips; FFmpeg produced a valid MP4 with a duration of about 2 seconds.
- A live Agnes generation and a Render deployment were not run from this patch build, so those still need to be checked after deployment.
