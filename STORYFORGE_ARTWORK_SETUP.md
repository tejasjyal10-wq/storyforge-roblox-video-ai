# StoryForge Image Generation

StoryForge uses the Agnes Image API for both standalone image creation and Character Library artwork. Shared story-reference sheets also use the Agnes Image model. Cloudflare Workers AI and the old OpenAI image route are no longer part of the active image-generation flow.

## Required Render environment variables

- `AGNES_API_KEY` — the existing private Agnes API key used by StoryForge.
- `AGNES_IMAGE_MODEL` — optional; defaults to `agnes-image-2.5-flash`.
- `AGNES_BASE_URL` — optional; defaults to `https://apihub.agnes-ai.com`.

Keep credentials in Render Environment settings only. Never put the API key in browser code or commit it to GitHub.

## Workspaces

- **Image Studio:** open `/image-studio.html` to generate standalone images from prompts. This is separate from video production and character creation.
- **Character Library:** save a character profile and use Generate Artwork to create its portrait. Character artwork is stored in PostgreSQL.
- **Story production:** the shared character-reference sheet continues to be generated through the Agnes Image API.
- **Video production:** the existing Agnes video endpoint remains unchanged.

## Storage note

Character portraits are stored as image bytes in PostgreSQL. Standalone Image Studio currently saves the provider's returned image URL as an asset record; provider URLs may expire. Download important standalone images or move to permanent object storage before relying on long-term archival.

## Limits

Generation depends on the Agnes account's available quota, rate limits, and service availability. Reusing the existing integration does not make image generation unlimited or necessarily free.
