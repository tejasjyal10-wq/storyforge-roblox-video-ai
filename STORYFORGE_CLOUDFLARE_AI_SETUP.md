# StoryForge Cloudflare AI patch

This patch switches StoryForge's story-planning text requests and character/reference artwork to Cloudflare Workers AI.

## Models

- Story planning, the Story Architect, scene prompts, and supervisor reviews: `@cf/google/gemma-4-26b-a4b-it`
- Character Library portraits and shared story reference sheets: `@cf/black-forest-labs/flux-1-schnell`

Both model IDs can be overridden with `CLOUDFLARE_TEXT_MODEL` and `CLOUDFLARE_IMAGE_MODEL`, but no extra variables are required for the defaults.

## Render environment

The backend reads these two existing Render environment variables:

- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`

Keep the token only in Render Environment settings. Do not put it in browser code or commit it to GitHub.

The shared reference sheets are saved in the existing PostgreSQL database (`DATABASE_URL`) and served from StoryForge so the video provider can reuse them. Character portraits continue to be saved in the Character Library database table.

## Install

1. Extract this ZIP into the root of the existing `storyforge-roblox-video-ai` repository, preserving the folders.
2. Replace the repository's `package.json` with the included one and add the included new files.
3. Commit and push the patch to the same GitHub repository connected to Render. Render should deploy the update.
4. Check the Render deploy logs for `Cloudflare Workers AI installed`. Then test story planning and Generate Artwork in the Character Library.

The startup installer updates the existing backend files in place. It is idempotent and validates the generated JavaScript before writing changes. It modifies only:
- `core/library-router.js`
- `core/storyforge-continuity-api.js`
- `core/storyforge-brain-engine.js`
- `apply-storyforge-brain-engine-v3.js`
- `package.json`

The ZIP contains only the new/updated patch files, not a copy of the full project.

## Free-plan limits and video generation

Cloudflare Workers AI's Free plan includes 10,000 Neurons per day across Workers AI usage; the allocation resets daily at 00:00 UTC. Requests fail after the Free allocation is exhausted. On a Workers Paid plan, usage above the included allocation can be billed. Confirm that the Cloudflare account is on the Workers Free plan if you want to avoid paid overage.

This patch does **not** change StoryForge's video provider. Video clip generation continues to use the existing Agnes integration and may have separate credits, limits, or charges. Cloudflare text/image generation does not make video generation free.
