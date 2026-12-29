"use strict";

const STYLE_GUIDES = {
  "Roblox-inspired 3D cinematic": "Unmistakable Roblox game-avatar artwork. Classic blocky avatar construction: block-shaped head, rectangular torso, geometric arms and legs, squared hands and feet, toy-like proportions, simplified face, smooth plastic-like surfaces and chunky accessories. Never photorealistic, never realistic human anatomy.",
  "Roblox-inspired 3D": "Unmistakable Roblox game artwork with blocky avatars, geometric body parts, simplified faces, toy-like proportions and a simplified game world. Never photorealistic.",
  "Roblox Cinematic": "Roblox game-cinematic artwork with unmistakably blocky Roblox avatars, geometric body parts, toy-like proportions and stylized game-world environments. Do not render realistic humans.",
  "Cinematic 3D": "Stylized cinematic 3D animation with designed character proportions, coherent materials, expressive lighting and a unified animated-film aesthetic.",
  "Realistic cinematic character illustration": "Polished realistic cinematic character illustration with coherent anatomy, natural materials, believable lighting and detailed but tasteful textures.",
  "Anime-inspired character illustration": "Clearly illustrated anime character artwork, intentional anime proportions, expressive drawn features, clean linework and cel-shaded colour. Not photorealistic.",
  "Anime-inspired": "Clearly illustrated anime artwork with drawn linework, stylized features and cel-shaded colouring. Not photorealistic.",
  "Photorealistic": "Photorealistic image with natural materials, believable lighting, realistic proportions and fine photographic detail.",
  "Digital painting": "Painterly digital illustration with visible brushwork, deliberate painted edges, layered colour and an authored illustration feel.",
  "Watercolour": "Traditional watercolour painting with translucent pigment washes, soft edges, subtle paper grain and controlled colour blooms.",
  "Comic book": "Graphic comic-book illustration with confident ink outlines, expressive shapes, halftone or graphic shadow treatment and bold colour blocking.",
  "Pixel art": "Authentic pixel art built from deliberate visible pixel clusters, controlled resolution, crisp edges and a limited coherent palette. No smooth 3D rendering.",
  "Fantasy concept art": "Professional fantasy concept illustration with imaginative world-building, atmospheric depth, designed silhouettes and painterly detail.",
  "Minimalist graphic design": "Minimal graphic-design composition using a small number of intentional shapes, clear hierarchy, restrained colour and generous negative space.",
  "Cinematic illustration": "Polished cinematic illustration with a deliberate visual language, clear focal hierarchy, atmospheric lighting and cohesive colour design."
};

function extractText(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) return content.map(part => typeof part?.text === "string" ? part.text : "").join("\n").trim();
  return "";
}

function createUniversalArtDirector({ baseUrl, apiKey, model } = {}) {
  const base = String(baseUrl || "https://apihub.agnes-ai.com").replace(/\/$/, "");
  const selectedModel = String(model || "agnes-2.5-flash");
  async function direct({ style, brief, purpose = "standalone artwork" } = {}) {
    if (!apiKey || !String(apiKey).trim()) {
      throw Object.assign(new Error("Universal Art Director is not configured. Add AGNES_API_KEY to the StoryForge service environment."), { status: 503 });
    }
    const chosenStyle = String(style || "Cinematic illustration").slice(0, 120);
    const guide = STYLE_GUIDES[chosenStyle] || "Follow the selected style faithfully. Do not drift into an unrelated rendering style.";
    const response = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: selectedModel,
        temperature: 0.2,
        max_tokens: 1400,
        messages: [
          {
            role: "system",
            content: [
              "You are StoryForge's Universal AI Art Director. Your job is to convert a creative brief into a precise image-generation prompt.",
              "Respect the selected art style as a hard constraint. Preserve all named identity traits, requested objects, story facts, clothing colours, composition and mood from the brief.",
              "Do not invent extra characters or change the user's subject. Add concrete visual instructions that help the image model execute the selected style.",
              "For Roblox styles, insist on unmistakably blocky game-avatar geometry, not a realistic human and not a generic smooth 3D human.",
              "For pixel art, require visible pixel clusters. For watercolor, require pigment washes and paper texture. For comic book, require inked graphic illustration. For anime, require drawn linework and cel shading. For photorealistic, explicitly allow photographic realism.",
              "Return only the final image-generation prompt. No headings, analysis, markdown fences, explanations or JSON."
            ].join(" "),
          },
          {
            role: "user",
            content: "Purpose: " + String(purpose).slice(0, 100) + "\nSelected style: " + chosenStyle + "\nStyle specification: " + guide + "\nCreative brief:\n" + String(brief || "").slice(0, 9000)
          }
        ]
      }),
      signal: AbortSignal.timeout(45000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = { raw }; }
    if (!response.ok) {
      const detail = data?.error?.message || data?.message || raw.slice(0, 350);
      throw Object.assign(new Error("Universal Art Director failed (" + response.status + "): " + detail), { status: response.status });
    }
    const prompt = extractText(data);
    if (!prompt) throw Object.assign(new Error("Universal Art Director returned an empty art direction prompt."), { status: 502 });
    return { prompt, model: selectedModel, style: chosenStyle };
  }
  return { direct };
}

module.exports = { STYLE_GUIDES, createUniversalArtDirector };
