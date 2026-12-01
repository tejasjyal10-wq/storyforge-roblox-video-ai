# StoryForge Continuity Engine — v1 deployment package

This update upgrades the existing continuity-aware multi-scene production flow into a supervised multi-agent production pipeline. It is designed to be copied into the existing repository while preserving the server, Studio, Production page, database layer, and current video provider integration.

## What it adds

- Studio controls for 1–10 scenes, including a custom count.
- Character & World Continuity Lock, enabled by default.
- Optional generation of one shared cast reference sheet. This makes one Agnes image-generation request per story; provider quota or billing may apply.
- A Story Architect AI reads the complete story and creates the shared Movie Bible plus exactly the requested number of chronological scenes.
- One role-specialized Scene Production Agent prepares each scene prompt. Scene agents receive the same Movie Bible and the complete ordered scene outline; up to three planning agents run concurrently.
- A Master Production Supervisor reviews the entire set of scene prompts for character, clothing, prop, world, timeline, action, and transition continuity. It can request corrections, blocks approval for unresolved high-severity issues, and blocks video submission when it cannot approve the plan after two review passes.
- Every final scene prompt receives a deterministic continuity contract containing the approved character, world, location, recurring-prop, and timeline rules. Prompt assembly reserves space for this mandatory contract so it is not cut off by long scene-agent output.
- Video clips are submitted through a bounded worker pool (1–3 workers, default 2) using the existing `agnes-video-2.5-flash` model.
- The same character reference image is sent to each clip using Agnes Video 2.5 reference mode (up to five image references are supported by the provider).
- Each video worker tracks a separate provider job ID. Active job IDs and completed clips are saved in browser local storage; server job persistence continues through the existing PostgreSQL integration. Resume reconnects to saved IDs instead of intentionally resubmitting active jobs.
- Existing single-clip configurations that do not include the continuity setting continue through the old production path.

## Important limits in this release

- Every scene is a separate 4-, 8-, or 12-second video clip. This package displays the clips individually; it does **not** combine them into one MP4 file.
- The AI agents use role-specific instructions on the configured planner model; they are coordinated AI roles, not separate model vendors or separately trained model copies.
- Planning now uses one architect request, one request per scene agent, and one or more supervisor reviews. This increases chat-model usage compared with the single-planner version.
- Parallel workers can reduce idle time when the provider accepts concurrent submissions, but they do not increase Agnes capacity or bypass provider rate limits. More workers can increase queue-full responses.
- A shared reference sheet and strict text instructions improve consistency, but generative video can still vary faces, clothing, or backgrounds. The system cannot guarantee identical pixels between clips.
- The Flash video model supports reference-image mode with up to five images according to the current Agnes model reference. Provider limits and pricing can change; check the Agnes account before generating a multi-scene story.
- StoryForge's startup installer raises the server-side hourly generation cap from 3 to 12 clip submissions to allow multi-scene stories and limited retries. This also increases possible usage per hour. Scene count is capped at 10.
- The current app has an existing 45-minute monitoring window for each clip. Active provider jobs can continue on the server/provider and can be reconnected from the same browser's saved Production state. The browser currently coordinates when later scene jobs are submitted; if the browser is closed, reopen the same browser and press Resume to dispatch remaining scenes. This release is not yet a fully server-side autonomous movie-batch scheduler.
- The Master Supervisor reviews the Movie Bible and scene prompts before video generation, and the dashboard tracks provider job statuses. This release does not extract and visually inspect rendered video frames, so it cannot automatically prove that the generated pixels match the character reference.

## Files in this package

Copy all included files/folders into the root of the existing repository, preserving folder structure:

- `apply-continuity-updates.js` — safe, idempotent startup patcher. It applies small edits to the existing `server.js`, `core/postgres-job-lifecycle.js`, `public/studio.html`, and `public/production.html` rather than replacing these large existing files.
- `agents/master-production-supervisor.js` — Story Architect, per-scene agent coordination, shared continuity contract, and Master Supervisor review.
- `core/storyforge-continuity-api.js` — supervised story planning and character-reference endpoint.
- `public/storyforge-continuity.js` — Studio controls, supervisor report, resumable multi-worker video generation UI.
- `tests/continuity-engine.test.js` — unit, agent orchestration, bounded-concurrency, API, and installer tests.
- `.github/workflows/storyforge-continuity-tests.yml` — GitHub Actions workflow for the new tests.

## Tablet-friendly deployment

1. Download and extract this ZIP.
2. In the existing GitHub repository, upload the files listed in the manifest to their matching paths. Replace existing files only where the manifest says to replace; add the new agent and workflow file. Keep the existing `package.json`, server, Postgres lifecycle, Studio/Production pages, and backup ZIP untouched.
3. Commit the changes to `main`. Render is configured to auto-deploy from `main` and uses `npm start`, so the installer runs before the server starts.
4. Open the GitHub **Actions** tab and check **StoryForge Continuity Engine Tests**.
5. After Render deploys, open Studio, choose the number of scenes, keep Continuity Lock enabled, and create a story.
6. Production creates the Movie Bible, runs the Scene Agents, obtains Master Supervisor approval, then (if selected) creates one shared character reference sheet and submits approved scene clips using the selected worker count.

## Verification

Run locally with Node.js 20 or later:

```bash
npm test
```

The startup patcher validates its target files before changing any of them and is safe to run repeatedly. It also updates the Studio helper text from the earlier sequential-generation wording to the supervised parallel-worker wording. If repository files drift from expected anchors, it stops with a clear error instead of applying a partial patch. The new supervisor API and browser worker pool do not replace `server.js` or the PostgreSQL lifecycle implementation. The UI tracks each provider job ID locally (same browser/device) and the server continues to persist each individual provider job in PostgreSQL when Neon is configured and available; this release does not yet provide a database-backed movie-batch record or combine the separate clips into one MP4. The Master Supervisor is a prompt-and-plan reviewer, not a visual frame inspector for completed videos.
