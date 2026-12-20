'use strict';

const DEFAULT_TEXT_MODEL = '@cf/google/gemma-4-26b-a4b-it';
const DEFAULT_IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

function getCredentials() {
  const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const apiToken = String(process.env.CLOUDFLARE_API_TOKEN || '').trim();
  if (!/^[a-f0-9]{32}$/i.test(accountId) || !apiToken) {
    const error = new Error('Cloudflare Workers AI is not configured. Check CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the server environment.');
    error.status = 503;
    throw error;
  }
  return { accountId, apiToken };
}

function modelEndpoint(accountId, model) {
  const value = String(model || '').trim();
  if (!/^@cf\/[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(value)) {
    const error = new Error('The configured Cloudflare Workers AI model ID is invalid.');
    error.status = 500;
    throw error;
  }
  const encodedModel = value.split('/').map((part, index) => index === 0 ? part.replace(/^@/, '@') : encodeURIComponent(part)).join('/');
  return `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(accountId)}/ai/run/${encodedModel}`;
}

async function runModel(model, input) {
  const { accountId, apiToken } = getCredentials();
  const url = modelEndpoint(accountId, model);
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(120000)
    });
  } catch (cause) {
    const error = new Error(`Cloudflare Workers AI could not be reached: ${cause?.message || 'network error'}`);
    error.status = 502;
    error.cause = cause;
    throw error;
  }

  const raw = await response.text();
  let payload;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = { raw: raw.slice(0, 400) };
  }

  if (!response.ok || payload.success === false) {
    const providerMessage = payload?.errors?.map(item => item?.message).filter(Boolean).join('; ') ||
      payload?.error?.message || payload?.message || `Cloudflare returned HTTP ${response.status}.`;
    const providerCode = payload?.errors?.[0]?.code;
    const quotaExceeded = response.status === 429 || Number(providerCode) === 3036 ||
      /daily (?:free )?allocation|free allocation|neurons per day|exceeded.*neurons/i.test(String(providerMessage));
    const error = new Error(`Cloudflare Workers AI: ${String(providerMessage).slice(0, 500)}`);
    error.status = quotaExceeded ? 429 : (response.status === 401 || response.status === 403 ? 503 : 502);
    error.providerCode = providerCode;
    throw error;
  }

  return payload.result ?? payload;
}

async function generateText({
  model = process.env.CLOUDFLARE_TEXT_MODEL || DEFAULT_TEXT_MODEL,
  messages,
  maxTokens = 5000,
  temperature = 0.15
} = {}) {
  if (!Array.isArray(messages) || !messages.length) {
    const error = new Error('At least one chat message is required for text generation.');
    error.status = 400;
    throw error;
  }
  const tokenLimit = Math.max(1, Math.min(12000, Math.floor(Number(maxTokens) || 5000)));
  const temp = Math.max(0, Math.min(2, Number.isFinite(Number(temperature)) ? Number(temperature) : 0.15));
  const result = await runModel(model, {
    messages,
    max_tokens: tokenLimit,
    temperature: temp
  });
  const text = typeof result?.response === 'string' ? result.response :
    typeof result?.output_text === 'string' ? result.output_text :
    typeof result?.text === 'string' ? result.text : '';
  if (!text.trim()) {
    const error = new Error('Cloudflare Workers AI returned an empty text response.');
    error.status = 502;
    throw error;
  }
  return text.trim();
}

async function generateImage({
  model = process.env.CLOUDFLARE_IMAGE_MODEL || DEFAULT_IMAGE_MODEL,
  prompt,
  steps = 4
} = {}) {
  const imagePrompt = String(prompt || '').trim().slice(0, 2048);
  if (!imagePrompt) {
    const error = new Error('An image prompt is required.');
    error.status = 400;
    throw error;
  }
  const diffusionSteps = Math.max(1, Math.min(8, Math.floor(Number(steps) || 4)));
  const result = await runModel(model, { prompt: imagePrompt, steps: diffusionSteps });
  const encoded = typeof result?.image === 'string' ? result.image : '';
  if (!encoded || !/^[a-z0-9+/]+={0,2}$/i.test(encoded)) {
    const error = new Error('Cloudflare FLUX did not return a valid base64 image.');
    error.status = 502;
    throw error;
  }
  const buffer = Buffer.from(encoded, 'base64');
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
    const error = new Error('The generated image was empty or exceeded the 15 MB storage limit.');
    error.status = 502;
    throw error;
  }
  return { buffer, mimeType: 'image/jpeg', model };
}

module.exports = {
  DEFAULT_TEXT_MODEL,
  DEFAULT_IMAGE_MODEL,
  getCredentials,
  runModel,
  generateText,
  generateImage
};
