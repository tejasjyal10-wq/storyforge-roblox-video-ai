# POLO AI planning integration

StoryForge can use POLO as its primary story planner while retaining its existing video-generation service.

## Runtime flow

1. StoryForge sends the story brief, scene count, duration, style and continuity settings to POLO's protected `POST /api/v1/plan` endpoint.
2. POLO creates one shared story/character/world bible, then requests each scene separately through KIRA. Output is bounded to 800 tokens per request; a malformed or truncated scene is retried without recreating completed scenes.
3. POLO validates the structured plan and returns its provider/fallback status.
4. StoryForge converts the plan to its current movie-bible and scene format, generates the final scene prompts locally, attaches job-scoped continuity memory and runs its own self-check.
5. If POLO is unavailable or reports its deterministic fallback, StoryForge can use the existing Agnes supervisor as a recovery path. This is recorded in the planning report.

POLO is responsible for story planning. The current StoryForge video clip provider remains unchanged; this integration does not make POLO a video-rendering engine.

## Render environment

Set these on the **POLO service**:
- `POLO_DEEP_BRAIN_ENABLED=true`
- `POLO_PLANNER_PROVIDER=kira`
- `KIRA_API_KEY` or `HF_TOKEN` as a private secret
- `POLO_API_TOKEN` as a private secret
- `KIRA_PLAN_BLUEPRINT_TOKENS=800`
- `KIRA_PLAN_SCENE_TOKENS=700`

In StoryForge Studio, use the same **Series / Project Name** for every episode (for example, `The Second Life`). StoryForge passes that name to POLO as the project memory key. Leave it blank for unrelated one-off stories.

Set these on the **StoryForge service**:
- `STORYFORGE_PLANNER_PROVIDER=polo`
- `POLO_API_BASE_URL=https://polo-v1.onrender.com` (change this to the actual POLO Render URL if it differs)
- `POLO_API_TOKEN` with exactly the same value as the POLO service's `POLO_API_TOKEN`

Keep `AGNES_API_KEY` configured in StoryForge for its current video-generation provider and as the backup planning path. Do not place any of these secrets in GitHub files or browser-side JavaScript.

## Verification

Use POLO's `GET /api/v1/diagnostics` endpoint. The planner should report:
- `deep_brain_enabled: true`
- `selected_planner_provider: kira_chunked`
- `planner_ready: true`
- `kira_configured: true`

After setting Render environment variables, wait for the two services to redeploy, then generate a small test story. In StoryForge's planning result, `agentReport.brainEngine.selected` should be `polo`, and `agentReport.polo.provider` should be `kira_chunked`. If the report selects `strong`, StoryForge used its Agnes recovery path instead.

## Limits

Chunking reduces single-response truncation. It does not remove the KIRA/Hugging Face request quota, the provider's per-model limits, Render timeouts, service availability, or any video provider's usage/cost limits. A KIRA outage or quota failure may activate the Agnes recovery route.
