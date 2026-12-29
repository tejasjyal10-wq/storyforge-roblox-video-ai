# POLO AI story-planning integration

StoryForge uses the existing POLO service for story planning when it is configured. Agnes remains the recovery planner, and the video-generation provider is unchanged.

## Runtime flow

1. In automatic planner mode, StoryForge sends the story brief, scene count, duration, style and continuity settings to POLO's protected `POST /api/v1/plan` endpoint when POLO credentials are configured.
2. POLO creates a shared story/character/world bible, then requests each scene separately through KIRA. Output is bounded per request; malformed or truncated scenes can be retried without recreating completed scenes.
3. StoryForge validates the structured plan, converts it to its movie-bible and scene format, adds job-scoped continuity memory and performs its own self-check.
4. If POLO is unavailable or its response fails validation, StoryForge uses the existing Agnes supervisor as a recovery path in automatic mode.
5. Agnes continues to generate the actual video clips. This planner change does not replace or modify the video provider.

## POLO service environment

Set these on the POLO service:
- `POLO_DEEP_BRAIN_ENABLED=true`
- `POLO_PLANNER_PROVIDER=kira`
- `KIRA_API_KEY` or `HF_TOKEN` as a private secret
- `POLO_API_TOKEN` as a private secret
- `KIRA_PLAN_BLUEPRINT_TOKENS=800`
- `KIRA_PLAN_SCENE_TOKENS=700`

Keep all tokens in the service's private environment settings. Do not commit them to GitHub or place them in browser code.

## StoryForge service environment

Set these on the StoryForge service:
- `POLO_API_BASE_URL=https://polo-ai-v2-duki.onrender.com` (this is also the adapter's default)
- `POLO_API_TOKEN` with exactly the same secret value as the POLO service's `POLO_API_TOKEN`
- `STORYFORGE_PLANNER_PROVIDER=auto` (default; POLO is preferred when configured and the UI has not explicitly selected Quick/Strong Brain)

Optional routing:
- `STORYFORGE_PLANNER_PROVIDER=agnes` to bypass POLO and use the existing Agnes planner.
- `STORYFORGE_PLANNER_PROVIDER=polo` to require POLO strictly. In this mode, a POLO failure is returned to the user rather than falling back to Agnes.

Keep `AGNES_API_KEY` configured in StoryForge for video generation and the Agnes planning recovery path. Character Library artwork, standalone Image Studio, and shared story-reference images use the existing Agnes Image integration (`AGNES_API_KEY`, with `AGNES_IMAGE_MODEL` optional). Video generation remains on the separate Agnes video endpoint. No OpenAI or Cloudflare image credential is required.

## Verification

Use POLO's `GET /api/v1/diagnostics` endpoint. The planner should report:
- `deep_brain_enabled: true`
- `selected_planner_provider: kira_chunked`
- `planner_ready: true`
- `kira_configured: true`

After configuring the services, generate a small test story with automatic planner mode. In StoryForge's planning result, `agentReport.brainEngine.selected` should be `polo`, and `agentReport.polo.provider` should be `kira_chunked`. If POLO is unavailable in automatic mode, the report should show Agnes recovery instead.

## Limits

POLO/KIRA request quotas, service availability, Render timeouts, and Agnes video-provider limits still apply. Automatic fallback helps planning recover from a POLO issue; it does not create additional video-generation credits or guarantee unlimited generation.
