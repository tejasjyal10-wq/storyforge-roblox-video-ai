"use strict";

const express = require("express");
const crypto = require("crypto");

function createLibraryRouter({ database }) {
  const router = express.Router();
  let schemaPromise = null;
  const artworkRequests = new Map();
  const ARTWORK_COOLDOWN_MS = 20000;
  const MAX_ARTWORK_BYTES = 15 * 1024 * 1024;

  const ready = async () => {
    if (!database || !database.configured) {
      const error = new Error("DATABASE_URL is not configured. Add PostgreSQL to enable persistent library storage.");
      error.status = 503;
      throw error;
    }
    if (!schemaPromise) {
      schemaPromise = database.query(`
        CREATE TABLE IF NOT EXISTS storyforge_characters (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          appearance TEXT NOT NULL DEFAULT '',
          personality TEXT NOT NULL DEFAULT '',
          voice TEXT NOT NULL DEFAULT '',
          image_url TEXT NOT NULL DEFAULT '',
          tags TEXT[] NOT NULL DEFAULT '{}',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS storyforge_assets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          asset_type TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          file_url TEXT NOT NULL,
          character_id TEXT REFERENCES storyforge_characters(id) ON DELETE SET NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        ALTER TABLE storyforge_characters
          ADD COLUMN IF NOT EXISTS artwork_data BYTEA,
          ADD COLUMN IF NOT EXISTS artwork_mime TEXT;
      `).catch(error => {
        schemaPromise = null;
        throw error;
      });
    }
    await schemaPromise;
  };

  const clean = (value, max = 3000) => String(value ?? "").trim().slice(0, max);
  const safeUrl = value => {
    if (!value) return "";
    try {
      const url = new URL(String(value));
      return ["http:", "https:"].includes(url.protocol) ? url.toString() : null;
    } catch {
      return null;
    }
  };
  const fail = (response, error) => response.status(error.status || 500).json({ error: error.message || "Library request failed." });

  function publicCharacter(row) {
    if (!row) return row;
    const { artwork_data: artworkData, artwork_mime: artworkMime, ...character } = row;
    character.has_artwork = Boolean(artworkData);
    character.artwork_url = artworkData ? `/api/library/characters/${encodeURIComponent(row.id)}/artwork` : "";
    return character;
  }

  function buildArtworkPrompt(character, style) {
    const tags = Array.isArray(character.tags) ? character.tags.join(", ") : "";
    return [
      "Create one original fictional character reference illustration for a story-production library.",
      `Character name: ${clean(character.name, 100) || "Unnamed character"}.`,
      `Role in the story: ${clean(character.role, 200) || "Not specified"}.`,
      `Appearance instructions (follow these closely): ${clean(character.appearance, 1800) || "Use the description to create a distinctive, coherent design."}.`,
      `Story description: ${clean(character.description, 1200) || "Not specified"}.`,
      `Personality cues for expression and posture: ${clean(character.personality, 800) || "Confident, natural expression"}.`,
      `Character tags: ${clean(tags, 300) || "Original character"}.`,
      `Art direction: ${style}.`,
      "Show exactly one character, full body, centered, facing mostly toward the viewer in a relaxed neutral standing pose.",
      "Keep face, hair, skin tone, clothing, proportions and distinctive features clear and internally consistent.",
      "Use a clean, simple studio background with soft cinematic lighting; make the character the clear focus.",
      "No captions, lettering, watermarks, logos, borders, extra people, character sheets, or UI elements."
    ].join("\n");
  }

  router.get("/status", async (_request, response) => {
    try {
      await ready();
      const characters = await database.query("SELECT COUNT(*)::int AS count FROM storyforge_characters");
      const assets = await database.query("SELECT COUNT(*)::int AS count FROM storyforge_assets");
      response.json({ persistent: true, database: "connected", characters: characters.rows[0].count, assets: assets.rows[0].count });
    } catch (error) { fail(response, error); }
  });

  router.get("/characters", async (_request, response) => {
    try {
      await ready();
      const result = await database.query("SELECT *, artwork_data IS NOT NULL AS has_artwork FROM storyforge_characters ORDER BY updated_at DESC");
      response.json({ characters: result.rows.map(publicCharacter) });
    } catch (error) { fail(response, error); }
  });

  router.get("/characters/:id/artwork", async (request, response) => {
    try {
      await ready();
      const result = await database.query("SELECT artwork_data, artwork_mime FROM storyforge_characters WHERE id=$1", [request.params.id]);
      if (!result.rowCount) return response.status(404).json({ error: "Character not found." });
      const row = result.rows[0];
      if (!row.artwork_data) return response.status(404).json({ error: "Artwork has not been generated for this character yet." });
      response.set("Cache-Control", "private, max-age=300");
      response.type(row.artwork_mime || "image/png").send(row.artwork_data);
    } catch (error) { fail(response, error); }
  });

  router.post("/characters", async (request, response) => {
    try {
      await ready();
      const body = request.body || {};
      const name = clean(body.name, 100);
      const image = safeUrl(body.image_url);
      if (!name) return response.status(400).json({ error: "Character name is required." });
      if (image === null) return response.status(400).json({ error: "Image URL must use HTTP or HTTPS." });
      const values = [
        "char_" + crypto.randomUUID(), name, clean(body.role, 100), clean(body.description),
        clean(body.appearance), clean(body.personality), clean(body.voice, 300), image,
        Array.isArray(body.tags) ? body.tags.map(tag => clean(tag, 30)).filter(Boolean).slice(0, 20) : []
      ];
      const result = await database.query(
        "INSERT INTO storyforge_characters(id,name,role,description,appearance,personality,voice,image_url,tags) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",
        values
      );
      response.status(201).json({ character: publicCharacter(result.rows[0]) });
    } catch (error) { fail(response, error); }
  });

  router.put("/characters/:id", async (request, response) => {
    try {
      await ready();
      const body = request.body || {};
      const image = safeUrl(body.image_url);
      if (image === null) return response.status(400).json({ error: "Image URL must use HTTP or HTTPS." });
      const result = await database.query(
        "UPDATE storyforge_characters SET name=$2,role=$3,description=$4,appearance=$5,personality=$6,voice=$7,image_url=$8,tags=$9,updated_at=NOW() WHERE id=$1 RETURNING *",
        [request.params.id, clean(body.name, 100), clean(body.role, 100), clean(body.description), clean(body.appearance), clean(body.personality), clean(body.voice, 300), image,
          Array.isArray(body.tags) ? body.tags.map(tag => clean(tag, 30)).filter(Boolean).slice(0, 20) : []]
      );
      if (!result.rowCount) return response.status(404).json({ error: "Character not found." });
      response.json({ character: publicCharacter(result.rows[0]) });
    } catch (error) { fail(response, error); }
  });

  router.post("/characters/:id/artwork", async (request, response) => {
    try {
      await ready();
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        return response.status(503).json({ error: "Artwork generation is not configured. Add OPENAI_API_KEY in your Replit Secrets, then restart StoryForge." });
      }

      const characterResult = await database.query(
        "SELECT id,name,role,description,appearance,personality,tags FROM storyforge_characters WHERE id=$1",
        [request.params.id]
      );
      if (!characterResult.rowCount) return response.status(404).json({ error: "Save the character before generating artwork." });
      const character = characterResult.rows[0];
      if (!clean(character.name, 100)) return response.status(400).json({ error: "Add a character name before generating artwork." });

      const styleOptions = new Set([
        "Roblox-inspired 3D cinematic",
        "Realistic cinematic character illustration",
        "Anime-inspired character illustration"
      ]);
      const requestedStyle = clean(request.body?.style, 100);
      const style = styleOptions.has(requestedStyle) ? requestedStyle : "Roblox-inspired 3D cinematic";

      const requestKey = `${request.ip || request.socket?.remoteAddress || "unknown"}:${request.params.id}`;
      const now = Date.now();
      const lastRequest = artworkRequests.get(requestKey) || 0;
      if (now - lastRequest < ARTWORK_COOLDOWN_MS) {
        return response.status(429).json({ error: "Please wait a few seconds before generating artwork again." });
      }
      artworkRequests.set(requestKey, now);
      if (artworkRequests.size > 2000) {
        for (const [key, timestamp] of artworkRequests) if (now - timestamp > ARTWORK_COOLDOWN_MS * 3) artworkRequests.delete(key);
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 120000);
      try {
        const imageResponse = await fetch("https://api.openai.com/v1/images/generations", {
          method: "POST",
          signal: controller.signal,
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: process.env.STORYFORGE_IMAGE_MODEL || "gpt-image-2.6-flare",
            prompt: buildArtworkPrompt(character, style),
            n: 1,
            size: "1024x1024",
            output_format: "png"
          })
        });
        const payload = await imageResponse.json().catch(() => ({}));
        if (!imageResponse.ok) {
          const providerMessage = payload?.error?.message || `Image provider returned HTTP ${imageResponse.status}.`;
          const error = new Error(providerMessage);
          error.status = imageResponse.status === 429 ? 429 : 502;
          throw error;
        }
        const encoded = payload?.data?.[0]?.b64_json;
        if (typeof encoded !== "string" || !encoded.length) {
          const error = new Error("The image provider returned no artwork. Please try again.");
          error.status = 502;
          throw error;
        }
        const imageBytes = Buffer.from(encoded, "base64");
        if (!imageBytes.length || imageBytes.length > MAX_ARTWORK_BYTES) {
          const error = new Error("The generated image was empty or larger than the allowed storage size.");
          error.status = 502;
          throw error;
        }
        const saved = await database.query(
          "UPDATE storyforge_characters SET artwork_data=$2,artwork_mime='image/png',updated_at=NOW() WHERE id=$1 RETURNING *",
          [request.params.id, imageBytes]
        );
        if (!saved.rowCount) return response.status(404).json({ error: "Character not found." });
        response.json({ character: publicCharacter(saved.rows[0]) });
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      if (error.name === "AbortError") error = Object.assign(new Error("Artwork generation timed out. Please try again."), { status: 504 });
      fail(response, error);
    }
  });

  router.delete("/characters/:id", async (request, response) => {
    try {
      await ready();
      const result = await database.query("DELETE FROM storyforge_characters WHERE id=$1", [request.params.id]);
      if (!result.rowCount) return response.status(404).json({ error: "Character not found." });
      response.json({ deleted: true });
    } catch (error) { fail(response, error); }
  });

  router.get("/assets", async (_request, response) => {
    try {
      await ready();
      const result = await database.query("SELECT a.*,c.name AS character_name FROM storyforge_assets a LEFT JOIN storyforge_characters c ON c.id=a.character_id ORDER BY a.created_at DESC");
      response.json({ assets: result.rows });
    } catch (error) { fail(response, error); }
  });

  router.post("/assets", async (request, response) => {
    try {
      await ready();
      const body = request.body || {};
      const name = clean(body.name, 120);
      const url = safeUrl(body.file_url);
      const type = ["image", "video", "audio", "document", "other"].includes(body.asset_type) ? body.asset_type : "other";
      if (!name || !url) return response.status(400).json({ error: "Asset name and valid HTTP(S) file URL are required." });
      const result = await database.query(
        "INSERT INTO storyforge_assets(id,name,asset_type,description,file_url,character_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
        ["asset_" + crypto.randomUUID(), name, type, clean(body.description), url, clean(body.character_id, 120) || null]
      );
      response.status(201).json({ asset: result.rows[0] });
    } catch (error) { fail(response, error); }
  });

  router.delete("/assets/:id", async (request, response) => {
    try {
      await ready();
      const result = await database.query("DELETE FROM storyforge_assets WHERE id=$1", [request.params.id]);
      if (!result.rowCount) return response.status(404).json({ error: "Asset not found." });
      response.json({ deleted: true });
    } catch (error) { fail(response, error); }
  });

  return router;
}

module.exports = { createLibraryRouter };
