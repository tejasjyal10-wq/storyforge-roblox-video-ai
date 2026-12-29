# StoryForge Image Studio

The standalone Image Studio is separate from video production and Character Library character creation.

- Open `/image-studio.html`.
- Enter a prompt, choose an art direction and supported aspect ratio, then generate.
- Generated image URLs can be saved as image records in Storage & Asset Library.
- The standalone generator and Character Library artwork both use the Agnes Image API through `AGNES_API_KEY` and `AGNES_IMAGE_MODEL` (default: `agnes-image-2.5-flash`).
- The shared story-reference sheet uses the same image model.
- Agnes may return temporary image URLs. Saving an asset record currently saves the provider URL, not a permanent binary copy; download important images separately until permanent image-object storage is added.
- Video generation remains on the existing Agnes video endpoint and is not changed by this feature.

Keep `AGNES_API_KEY` in Render Environment settings only. Never place it in browser code or GitHub.
