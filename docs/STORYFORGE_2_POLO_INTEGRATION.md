# StoryForge 2.0 — POLO Integration Plan

Status: development blueprint; existing StoryForge behavior is preserved until changes are tested.

## Product direction
StoryForge remains a dedicated story-to-video production application. POLO provides shared intelligence and infrastructure; StoryForge owns the creative workflow and production interface.

## Application experience
- Distinct StoryForge identity, home page and app icon.
- Project library and project creation.
- Story Studio for prompts, scripts and scene planning.
- Character and world bible.
- Production queue and provider settings.
- Video review, feedback and export.
- Clear job states, retries and error explanations.

## POLO integration
Use versioned, authenticated POLO APIs for:
- Story/scene planning and structured outputs.
- Character/world continuity context.
- Quality review and contradiction checks.
- Optional project memory retrieval.

Keep video generation providers and media assembly behind StoryForge's own provider interfaces. POLO downtime must not prevent users from opening projects, editing scripts or reviewing already-generated media.

## Delivery gates
1. Audit existing frontend, backend, tests, storage and provider integrations.
2. Preserve the current production branch and deploy.
3. Upgrade the home page and navigation without deleting existing workflows.
4. Agree and document POLO API contracts before connecting services.
5. Add integration tests, timeouts, retries and graceful offline/degraded states.
