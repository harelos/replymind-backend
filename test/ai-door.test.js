// The AI engine is a setting: model, key, base URL, reasoning effort and token factor come from env.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
function fresh(env) {
  const keys = ['AI_BASE_URL', 'AI_API_KEY', 'AI_MODEL', 'AI_REASONING_EFFORT', 'AI_TOKEN_FACTOR', 'OPENAI_API_KEY'];
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, env);
  delete require.cache[path.resolve(__dirname, '../lib/ai.js')];
  return require('../lib/ai.js');
}
test('defaults stay OpenAI gpt-4o-mini, nothing extra sent', () => {
  const { MODEL, params } = fresh({ OPENAI_API_KEY: 'sk-test' });
  assert.strictEqual(MODEL, 'gpt-4o-mini');
  assert.deepStrictEqual(params({ model: MODEL, max_tokens: 600, temperature: 0.5 }), { model: 'gpt-4o-mini', max_tokens: 600, temperature: 0.5 });
});
test('Groq-style engine: model, reasoning effort and token factor from env', () => {
  const { MODEL, params, ai } = fresh({ AI_BASE_URL: 'https://api.groq.com/openai/v1', AI_API_KEY: 'gsk-test', AI_MODEL: 'openai/gpt-oss-120b', AI_REASONING_EFFORT: 'low', AI_TOKEN_FACTOR: '3' });
  assert.strictEqual(MODEL, 'openai/gpt-oss-120b');
  assert.deepStrictEqual(params({ model: MODEL, max_tokens: 600 }), { model: 'openai/gpt-oss-120b', max_tokens: 1800, reasoning_effort: 'low' });
  const c = ai();
  assert.strictEqual(c.baseURL, 'https://api.groq.com/openai/v1');
  assert.strictEqual(c.apiKey, 'gsk-test');
});
test('no route builds its own OpenAI client or hard-codes the model', () => {
  const fs = require('node:fs');
  for (const f of ['generate.js', 'auth.js', 'convertiq.js']) {
    const s = fs.readFileSync(path.join(__dirname, '../routes', f), 'utf8');
    assert.ok(!/new OpenAI\(/.test(s), f + ' builds its own client');
    assert.ok(!/model:\s*'gpt-4o-mini'/.test(s), f + ' hard-codes the model');
  }
});
