"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createUniversalArtDirector, STYLE_GUIDES } = require("../agents/universal-art-director");

test("Universal Art Director sends selected style and brief to the configured chat model", async () => {
  const originalFetch = global.fetch;
  let requestBody;
  global.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: "A carefully art-directed image prompt." } }] })
    };
  };
  try {
    const agent = createUniversalArtDirector({ apiKey: "test-key", model: "test-chat-model" });
    const result = await agent.direct({
      style: "Roblox-inspired 3D cinematic",
      purpose: "character portrait",
      brief: "Alex, dark hair, black shirt and beige trousers."
    });
    assert.equal(result.prompt, "A carefully art-directed image prompt.");
    assert.equal(result.model, "test-chat-model");
    assert.match(requestBody.messages[0].content, /Universal AI Art Director/);
    assert.match(requestBody.messages[1].content, /Roblox-inspired 3D cinematic/);
    assert.match(requestBody.messages[1].content, /block-shaped|blocky/i);
    assert.match(requestBody.messages[1].content, /Alex/);
  } finally {
    global.fetch = originalFetch;
  }
});

test("Universal Art Director has dedicated guidance for all Image Studio styles", () => {
  for (const style of [
    "Roblox-inspired 3D", "Anime-inspired", "Photorealistic", "Digital painting",
    "Watercolour", "Comic book", "Pixel art", "Fantasy concept art",
    "Minimalist graphic design", "Cinematic illustration"
  ]) {
    assert.ok(STYLE_GUIDES[style], "Missing style guide: " + style);
  }
});

test("Universal Art Director reports missing API configuration", async () => {
  const agent = createUniversalArtDirector({ apiKey: "" });
  await assert.rejects(() => agent.direct({ style: "Pixel art", brief: "A small castle" }), /AGNES_API_KEY/);
});
