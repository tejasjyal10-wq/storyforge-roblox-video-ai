# StoryForge Volume & Continuity Repair v1

This is a **patch-only package** for the existing StoryForge repository. It is not a replacement project and contains no copy of the website.

## Files in this ZIP

- `package.json` — updated lifecycle hooks only; keeps the existing start and test commands intact.
- `apply-storyforge-volume-repair-v1.js` — new idempotent repair installer.
- `tests/volume-repair-v1.test.js` — tests for the repair.
- `README_VOLUME_REPAIR_V1.md` — this file.

## What it repairs

1. **Restores character reference images in actual video submissions.** The continuity UI and server accept up to five reference image URLs, but the v6 server-engine installer was replacing the request with a text-only request. This repair makes that installer send `mode: "reference"` and the `images` array when reference images are present; otherwise it continues to submit text-to-video normally.
2. **Uses conservative free-tier defaults.** The character reference-sheet checkbox is off by default, avoiding an extra image-generation request for every new story unless the user enables it. The default video worker count is one to reduce concurrent submissions against a provider's free-tier request limits. The user can still select more workers manually.
3. **Keeps Agnes as the default story-planning provider.** The existing alternate planner path is used only if explicitly selected in the deployment environment; this patch does not require its credentials or connect a new provider.
4. **Runs automatically with the existing deployment commands.** The patch installer is appended to `prestart` and `pretest`; Render's normal `npm start` lifecycle runs `prestart` before the current `start` script.

## Install

1. Extract this ZIP.
2. In the existing GitHub repository, replace `package.json` with the included file.
3. Add `apply-storyforge-volume-repair-v1.js` to the repository root.
4. Add `tests/volume-repair-v1.test.js` under the existing `tests` folder.
5. Commit and push to the existing `main` branch. Render should deploy from the repository as it currently does.

The repair is idempotent and validates every target file before writing any of them. It does not overwrite `server.js`, `studio.html`, or the rest of the project; it repairs the existing v6 installer so its generated server keeps the character-reference request.

## Optional manual run

From the repository root, run:

```bash
node apply-storyforge-volume-repair-v1.js
node --test tests/volume-repair-v1.test.js
```

## Important limits

This patch does **not** create unlimited free provider quota, bypass Agnes account limits, or promise a fixed number of free videos. The one-worker default is a cautious setting, not a way to bypass the provider's own quota. Character references may still incur image-model usage when enabled. It also does not introduce an unverified backup video provider.
