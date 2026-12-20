# StoryForge Character Artwork Button — Patch Only

## Files in this ZIP

- `public/library.html` — adds the Artwork Style selector, preview area and Generate Artwork button to the character dialog.
- `public/library.js` — saves the character before generation, requests artwork, displays it and refreshes the portrait in the library.
- `public/library.css` — styles the preview, action area and portrait image.
- `core/library-router.js` — adds the server-side image-generation route and persistent PostgreSQL artwork storage.

## Replit setup

1. Upload/extract this ZIP at the **root of your existing StoryForge Replit project**, allowing these files to replace the matching paths. Do not extract them inside a new nested folder.
2. In Replit Secrets, add `OPENAI_API_KEY` with an API key for an OpenAI API account authorised to use image generation. Never put the key in frontend code or commit it to Git.
3. Optional: add `STORYFORGE_IMAGE_MODEL` to override the default image model. The default in this patch is `gpt-image-2.6-flare`.
4. Restart StoryForge. Open `/library.html`, create or edit a character, fill in the appearance, choose an artwork style, then press **GENERATE ARTWORK**.

The library also needs its existing PostgreSQL `DATABASE_URL` configured. This patch adds `artwork_data` and `artwork_mime` columns automatically when the library router starts. Generated image bytes are stored in PostgreSQL and served through the app, so the selected artwork remains available after refresh/restart. The generated artwork becomes the character card portrait automatically.

Image generation uses the OpenAI Images API from the server; API usage may be billed to the API account configured in Replit. Check the account's billing/usage settings before enabling it.

## Notes

- The image-generation API key stays on the server and is never sent to the browser.
- The Generate Artwork action first saves the current character form, then generates and stores the artwork.
- A short per-character cooldown helps prevent accidental duplicate generation requests.
- Existing externally hosted reference image URLs continue to work; generated artwork takes priority as the visible portrait.
