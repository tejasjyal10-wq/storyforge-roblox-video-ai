/**
 * Structured JSON response helper for StoryForge.
 *
 * Normalizes common chat-completion response formats (including arrays of
 * content blocks) before parsing JSON, then retries once when parsing or
 * validation fails.
 */

function extractModelText(value) {
  if (typeof value === "string") return value.trim();

  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        if (!part || typeof part !== "object") return "";
        if (typeof part.text === "string") return part.text;
        if (typeof part.content === "string") return part.content;
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }

  if (value && typeof value === "object") {
    if (typeof value.content === "string" || Array.isArray(value.content)) {
      return extractModelText(value.content);
    }
    if (typeof value.text === "string" || Array.isArray(value.text)) {
      return extractModelText(value.text);
    }
  }

  return "";
}

function stripJsonFences(text) {
  return String(text || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function parseJsonResponse(value) {
  const text = stripJsonFences(extractModelText(value));
  if (!text) throw new Error("The planning model returned an empty response.");

  try {
    return JSON.parse(text);
  } catch (firstError) {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        // Preserve the original parse error below.
      }
    }
    throw new Error(`The planning model did not return valid JSON: ${firstError.message}`);
  }
}

/**
 * @param {object} options
 * @param {(request: object) => Promise<any>} options.callModel
 * @param {object} options.request - Provider request payload.
 * @param {(parsed: any) => boolean|void} [options.validate]
 * @param {number} [options.maxAttempts=2]
 * @param {string} [options.retryInstruction]
 */
async function requestStructuredJson({
  callModel,
  request,
  validate,
  maxAttempts = 2,
  retryInstruction = "Return exactly one valid JSON object. Do not include Markdown, code fences, or commentary. Use double-quoted JSON keys and strings.",
}) {
  if (typeof callModel !== "function") {
    throw new TypeError("requestStructuredJson requires a callModel function.");
  }

  const attempts = Math.max(1, Number(maxAttempts) || 2);
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const currentRequest = { ...request };

    if (attempt > 1) {
      const messages = Array.isArray(currentRequest.messages)
        ? [...currentRequest.messages]
        : [];

      messages.push({
        role: "user",
        content: `${retryInstruction}\n\nThe previous response was invalid. Please correct it and return only valid JSON.`,
      });

      currentRequest.messages = messages;
      currentRequest.temperature = Math.min(
        typeof currentRequest.temperature === "number"
          ? currentRequest.temperature
          : 0.2,
        0.2
      );
    }

    try {
      const response = await callModel(currentRequest);
      const content =
        response?.choices?.[0]?.message?.content ??
        response?.message?.content ??
        response?.content ??
        response;

      const parsed = parseJsonResponse(content);

      if (typeof validate === "function") {
        const valid = validate(parsed);
        if (valid === false) {
          throw new Error("The planning model returned JSON that failed validation.");
        }
      }

      return parsed;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("Unable to obtain valid structured JSON.");
}

module.exports = {
  requestStructuredJson,
  extractModelText,
  parseJsonResponse,
};
