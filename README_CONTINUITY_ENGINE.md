# StoryForge Continuity Engine — v1 deployment package

This package adds a continuity-aware multi-scene production flow to the existing StoryForge repository. It is designed to be copied into the repository root; it does not replace the application or rebuild its existing server.

## What it adds

- Studio controls for 1–10 scenes, including a custom count.
- Character & World Continuity Lock, enabled by default.
- Optional generation of one shared cast reference sheet. This makes one Agnes image-generation request per story; provider quota or billing may apply.
- Movie planning through Agnes chat model `agnes-2.5-flash`.
- Video clips generated sequentially through the existing `agnes-video-2.5-flash` model.
- The same character reference image is sent to each clip using Agnes Video 2.5 reference mode (up to five image references are supported by the provider).
- Batch progress is saved in browser local storage; the user can resume a saved scene job without deliberately creating a duplicate job.
- Existing single-clip configurations that do not include the continuity setting continue through the old production path.

## Important limits in this release

- Every scene is a separate 4-, 8-, or 12-second video clip. This package displays the clips individually; it does **not** combine them into one MP4 file.
- A shared reference sheet and strict text instructions improve consistency, but generative video can still vary facial or clothing details. It is not a mathematical guarantee of identical pixels.
- The Flash video model supports reference-image mode with up to five images according to the current Agnes model reference. Provider limits and pricing can change; check the Agnes account before generating a multi-scene story.
- StoryForge's server-side hourly generation cap is raised from 3 to 12 clip submissions to allow a 10-scene story. This also increases the possible usage per hour. Scene count is capped at 10.
- The current app has an existing 45-minute monitoring window for each clip. A saved scene job can be resumed from the Production page.

## Files in this package

Copy all included files/folders into the root of the existing repository, preserving folder structure:

- `apply-continuity-updates.js` — safe, idempotent startup patcher. It applies small edits to the existing `server.js`, `core/postgres-job-lifecycle.js`, `public/studio.html`, and `public/production.html` rather than replacing these large existing files.
- `core/storyforge-continuity-api.js` — story planner, character-reference endpoint, and continuity validation.
- `public/storyforge-continuity.js` — Studio controls and sequential multi-clip production UI.
- `tests/continuity-engine.test.js` — local unit and patcher tests.
- `.github/workflows/storyforge-continuity-tests.yml` — GitHub Actions workflow for the new tests.
- `package.json` — preserves the current Express/Postgres dependencies and runs the patcher before `npm start` and `npm test`.

## Tablet-friendly deployment

1. Download and extract this ZIP.
2. In the existing GitHub repository, upload the included files to the same paths, replacing `package.json` and adding the new files. Do not delete existing StoryForge files.
3. Commit the changes to `main`. Render is configured to auto-deploy from `main` and uses `npm start`, so the installer runs before the server starts.
4. Open the GitHub **Actions** tab and check **StoryForge Continuity Engine Tests**.
5. After Render deploys, open Studio, choose the number of scenes, keep Continuity Lock enabled, and create a story.
6. Production first creates the movie plan, then (if selected) creates one character reference sheet, then generates the scene clips in order.

## Verification

Run locally with Node.js 20 or later:

```bash
npm test
```

The patcher validates all target files before changing any of them and is safe to run repeatedly. If the existing repository files have drifted from the expected anchors, it stops with a clear error instead of applying a partial patch.
