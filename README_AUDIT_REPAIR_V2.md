# StoryForge Audit Repair v2 — patch only

This is a patch for the existing `storyforge-roblox-video-ai` repository. It is not a replacement StoryForge project.

## What the audit found and what this repair fixes

1. **MP4 setup was not connected to Render startup.** The repository already had the merger module and installer, but `package.json` did not install `ffmpeg-static` or invoke the MP4 installer after Server Engine v6. This patch wires those steps in the correct order.
2. **Generation-limit mismatch could stop startup.** Continuity setup changes the app limit from 3 to 12 before Server Engine v6 runs. The earlier MP4 installer only recognized the original 3-limit declaration. The repaired installer accepts both forms and defaults to 12.
3. **Optional app-level cap.** Set `STORYFORGE_GENERATION_LIMIT=0` in Render to turn off StoryForge's own hourly cap. Positive values set a per-IP rolling-hour cap. This does not add Agnes credits, increase its free quota, or bypass Agnes rate limits or queue limits. The default stays 12.
4. **Expired MP4 recovery.** The browser checks whether a saved merge still exists. If Render has recycled temporary merge files or the merge job expired, StoryForge can rebuild the MP4 from the saved completed scene jobs instead of leaving a dead link.
5. **Outdated Studio text.** The Studio page now explains that the duration selector applies to each scene and that completed scenes are assembled into a movie.
6. **CI test mismatch.** Two brain-engine tests expected POLO to be selected automatically. The updated tests verify that the default planner does not select POLO automatically and that POLO is used only when explicitly selected in the deployment configuration.
7. **Startup script clobbering.** The Dual-Brain v3 installer previously overwrote the package start/test scripts with shorter commands, silently removing later V6 and MP4 startup steps on subsequent launches. The repair makes it preserve the complete script chain and insert itself before V6 / test execution.

## Files in this ZIP

- `package.json` — replace the existing file; includes `ffmpeg-static` and the correct installer order.
- `apply-storyforge-unlimited-mp4-v1.js` — replace the earlier v1 installer with the version that supports the continuity 12-request default and expired-merge recovery.
- `apply-storyforge-audit-repair-v2.js` — idempotent repair installer for the Studio text, planner tests, package wiring, and Dual-Brain startup-script preservation.
- `tests/storyforge-unlimited-mp4-installer.test.js` — updated regression tests for both generation-limit declarations and merge recovery.
- `tests/audit-repair-v2.test.js` — tests the audit installer and startup wiring.

The existing `core/storyforge-video-merger.js` is already in the current repository, so it is not duplicated in this patch. The existing continuity, agent, supervisor, retry, and PostgreSQL files are preserved.

## Installation

1. Extract the ZIP into the **root** of the existing repository, keeping the folder structure.
2. Replace the existing `package.json`, `apply-storyforge-unlimited-mp4-v1.js`, and `tests/storyforge-unlimited-mp4-installer.test.js` with the included versions. Add the new v2 installer, new test, and this README. Do not delete existing files.
3. Commit and push the changes to the GitHub repository connected to Render.
4. Redeploy on Render. The updated `package.json` adds `ffmpeg-static`; Render must install the updated dependencies before starting the service.
5. Keep `STORYFORGE_GENERATION_LIMIT` unset for the default 12 requests per IP per hour. Set it to `0` only if you intentionally want to remove StoryForge's own cap.

## Important limitations

- Agnes remains the only video provider. This patch does not create more Agnes free credits or guarantee unlimited free video generation.
- Removing StoryForge's cap does not bypass Agnes' account quota, API rate limit, or provider queue.
- The generation endpoint does not currently require user login. Disabling the app cap on a public website can allow visitors to consume the configured Agnes quota. Leave the default cap in place unless you have separately restricted access.
- A merged MP4 is kept in temporary Render storage for about one hour. A deploy or instance restart can remove it. The browser repair can rebuild it from saved scene-job IDs when the scene jobs are recoverable; this requires PostgreSQL-backed job persistence (`DATABASE_URL`) after a restart.
- Scene batches completed before the earlier MP4 update may not contain the job IDs required for merging. Those older batches may need to be generated again after installing the repair.
- MP4 assembly uses Render CPU and temporary disk, but it does not submit another Agnes video-generation request.

## Validation performed for this patch

- JavaScript syntax checks passed for both installers and both test files.
- Thirteen focused local tests passed, including a continuity-shaped combined install test, migration tests for the earlier v1 repair, and a regression case for the continuity engine's 12-request declaration.
- A full live Agnes generation and Render deployment were not run here. Re-check the deployment logs after upload.
