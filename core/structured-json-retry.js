/**
 * StoryForge structured-output retry helper.
 * This interface matches apply-story-planning-repair.js.
 */

function extractModelText(value) {
  if (typeof value === "string") return value.trim();

  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      if (typeof part.text === "string") return part.text;
      if (typeof part.content === "string") return part.content;
      return "";
    }).filter(Boolean).join("\n").trim();
  }

  if (value && typeof value === "object") {
    if (value.content !== undefined) return extractModelText(value.content);
    if (value.text !== undefined) return extractModelText(value.text);
    if (value.choices?.[0]?.message?.content !== undefined) {
      return extractModelText(value.choices[0].message.content);
    }
  }
  return "";
}

function stripJsonFences(value) {
  return String(value || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

async function requestStructuredJson({
  callChat,
  parseJson = JSON.parse,
  role = "StoryForge Production Agent",
  system = "",
  user = "",
  maxTokens = 3500,
  temperature = 0.15,
  validate,
  maxAttempts = 2
} = {}) {
  if (typeof callChat !== "function") {
    throw new TypeError("requestStructuredJson requires callChat.");
  }
  if (typeof parseJson !== "function") {
    throw new TypeError("requestStructuredJson requires parseJson.");
  }

  const attempts = Math.max(1, Number(maxAttempts) || 2);
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const request = {
      role,
      system: attempt === 1
        ? String(system || "")
        : `${String(system || "")}\n\nSTRICT JSON RECOVERY: Return exactly one valid JSON object. No Markdown, code fences, explanations, or text outside the JSON.`,
      user: attempt === 1
        ? String(user || "")
        : String(user || "") + "\\n\\nSTRICT JSON RECOVERY: The previous attempt could not be parsed or failed validation (" + String(lastError?.message || "Invalid JSON").slice(0, 320) + "). Rebuild the complete response from the original instructions. Do not quote, continue, or repeat the previous response. Return one complete valid JSON object only.",
      maxTokens,
      temperature: attempt === 1 ? temperature : Math.min(Number(temperature) || 0.15, 0.1)
    };

    try {
      const response = await callChat(request);
      const raw = extractModelText(
        response?.choices?.[0]?.message?.content ??
        response?.message?.content ??
        response?.content ??
        response
      );

      if (!raw) throw new Error("The model returned an empty response.");
      const cleaned = stripJsonFences(raw);
      let parsed;

      try {
        parsed = parseJson(cleaned);
      } catch (firstError) {
        const start = cleaned.indexOf("{");
        const end = cleaned.lastIndexOf("}");
        if (start >= 0 && end > start) {
          try {
            parsed = parseJson(cleaned.slice(start, end + 1));
          } catch {
            throw firstError;
          }
        } else {
          throw firstError;
        }
      }

      if (typeof validate === "function") {
        const validated = validate(parsed);
        if (validated === false) {
          throw new Error("The response failed structured-output validation.");
        }
        if (validated !== undefined && validated !== true) {
          parsed = validated;
        }
      }
      return parsed;
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    `The ${role} did not return valid JSON after ${attempts} attempt(s): ${lastError?.message || "Unknown error"}`
  );
}

module.exports = { requestStructuredJson, extractModelText };
