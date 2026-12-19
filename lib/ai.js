// One door to the AI model for every route (19.12.2026, move to the Contabo server).
// The engine is a setting, not code: any OpenAI-compatible API works.
//   AI_BASE_URL          e.g. https://api.groq.com/openai/v1   (empty = OpenAI itself)
//   AI_API_KEY           the key for that API                    (empty = OPENAI_API_KEY)
//   AI_MODEL             e.g. openai/gpt-oss-120b                (empty = gpt-4o-mini)
//   AI_REASONING_EFFORT  low|medium|high for reasoning models    (empty = not sent)
//   AI_TOKEN_FACTOR      multiplies every max_tokens (reasoning models spend tokens thinking)
// The client is made on first use, so a server without a key still starts and answers /health.
const OpenAI = require('openai');

let client = null;
function ai() {
  if (!client) {
    client = new OpenAI({
      apiKey: process.env.AI_API_KEY || process.env.OPENAI_API_KEY,
      baseURL: process.env.AI_BASE_URL || undefined,
    });
  }
  return client;
}

const MODEL = process.env.AI_MODEL || 'gpt-4o-mini';

function params({ max_tokens, ...rest }) {
  const out = { ...rest, model: rest.model || MODEL };
  if (max_tokens) out.max_tokens = Math.round(max_tokens * (Number(process.env.AI_TOKEN_FACTOR) || 1));
  if (process.env.AI_REASONING_EFFORT) out.reasoning_effort = process.env.AI_REASONING_EFFORT;
  return out;
}

module.exports = { ai, MODEL, params };
