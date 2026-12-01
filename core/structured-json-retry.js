'use strict';

function stringifyOutput(value) {
  if (typeof value === 'string') return value;
  try {
    const encoded = JSON.stringify(value);
    return typeof encoded === 'string' ? encoded : String(value ?? '');
  } catch {
    return String(value ?? '');
  }
}

/**
 * Request a model response, parse it, and validate the parsed value. Invalid
 * JSON or schema failures get one bounded correction attempt. Network/provider
 * errors are not retried here; the caller can report those accurately.
 */
async function requestStructuredJson({
  callChat,
  parseJson,
  role,
  system,
  user,
  maxTokens,
  temperature,
  validate,
  maxAttempts = 2,
  previousOutputLimit = 9000
} = {}) {
  if (typeof callChat !== 'function') throw new TypeError('callChat must be a function.');
  if (typeof parseJson !== 'function') throw new TypeError('parseJson must be a function.');
  if (typeof role !== 'string' || !role.trim()) throw new TypeError('role must be a non-empty string.');
  if (validate !== undefined && typeof validate !== 'function') throw new TypeError('validate must be a function.');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) {
    throw new TypeError('maxAttempts must be an integer from 1 to 3.');
  }

  let lastError = null;
  let previousOutput = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const retrySystem = attempt === 1 ? system : [
      system,
      'STRICT JSON RECOVERY: Your previous response could not be parsed or did not satisfy the required schema. Return one complete valid JSON object only, without markdown or commentary.'
    ].filter(Boolean).join('\n\n');
    const retryUser = attempt === 1 ? user : [
      user,
      'Correct your previous response and return the complete JSON object.',
      'Validation error: ' + (lastError?.message || 'Invalid JSON response.'),
      'Previous response for correction only:',
      previousOutput.slice(0, Math.max(500, Math.min(20000, previousOutputLimit)))
    ].filter(Boolean).join('\n\n');

    const raw = await callChat({ role, system: retrySystem, user: retryUser, maxTokens, temperature });
    try {
      const parsed = parseJson(raw);
      return typeof validate === 'function' ? validate(parsed) : parsed;
    } catch (error) {
      lastError = error;
      previousOutput = stringifyOutput(raw);
    }
  }

  const failure = new Error(`${role} did not return valid JSON after ${maxAttempts} attempt(s): ${lastError?.message || 'invalid response'}`);
  if (lastError) failure.cause = lastError;
  throw failure;
}

module.exports = { requestStructuredJson };
