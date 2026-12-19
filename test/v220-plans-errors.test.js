// v2.2.0: one plan definition (Free 15/5/3, Pro $9/$69), login error codes,
// Paddle prices from the environment, plain labels, scrubbed Sentry, health.
// Run: npm test   (no network, no Postgres: stand-ins as in the other test file)
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const express = require('express');

const dbPath = require.resolve(path.join(__dirname, '..', 'db', 'database.js'));
const tokenPath = require.resolve(path.join(__dirname, '..', 'middleware', 'validateToken.js'));
const openaiPath = require.resolve('openai');
let currentUser = { id: 3, email: 'a@example.com', plan: 'free', monthly_use_count: 11, total_replies: 11 };
const fakeDb = {
  getUserByEmail: async () => null,
  checkAndDowngradeTrial: async (u) => u,
  getTrialStatus: () => ({}),
  getReplyChoiceCount: async () => 0,
  incrementUseCount: async () => 1,
  updateStreak: async () => 1,
  getUserById: async () => ({ ...currentUser, monthly_use_count: currentUser.monthly_use_count + 1, total_replies: currentUser.total_replies + 1 }),
  initDB: async () => {},
};
const proxy = new Proxy(fakeDb, { get: (t, k) => (k in t ? t[k] : async () => null) });
if (!require.cache[dbPath]) require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: proxy };
if (!require.cache[tokenPath]) require.cache[tokenPath] = { id: tokenPath, filename: tokenPath, loaded: true,
  exports: (req, res, next) => { req.user = currentUser; req.userId = currentUser.id; next(); } };
class FakeOpenAI { constructor() { this.chat = { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({ text: 'Thursday works.' }) } }], usage: {} }) } }; } }
if (!require.cache[openaiPath]) require.cache[openaiPath] = { id: openaiPath, filename: openaiPath, loaded: true, exports: FakeOpenAI };
process.env.OPENAI_API_KEY = 'test';

async function call(app, method, url, body) {
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
    return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
  } finally { srv.close(); }
}
function routes() {
  const app = express(); app.use(express.json());
  app.use('/api/auth', require('../routes/auth'));
  app.use('/api/generate', require('../routes/generate'));
  return app;
}

test('plans: Free = 15 replies a month, 5 intents, 3 contacts; Pro = $9 / $69', () => {
  const { PLAN_LIMITS, PRO_PRICING } = require('../config/plans');
  assert.strictEqual(PLAN_LIMITS.free.monthlyReplies, 15);
  assert.strictEqual(PLAN_LIMITS.free.intents.length, 5);
  assert.strictEqual(PLAN_LIMITS.free.contacts, 3);
  assert.deepStrictEqual([PRO_PRICING.monthly, PRO_PRICING.annual, PRO_PRICING.annualSavePct], [9, 69, 36]);
});

test('/me reports the same limits the server enforces', async () => {
  currentUser = { id: 3, email: 'a@example.com', plan: 'free', monthly_use_count: 11, total_replies: 11 };
  const r = await call(routes(), 'GET', '/api/auth/me');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.user.planLimits.contacts, 3);
  assert.strictEqual(r.json.user.planLimits.monthlyReplies, 15);
  assert.strictEqual(r.json.user.proPricing.annual, 69);
});

test('login: a wrong email/password is 401 INVALID_CREDENTIALS (the extension tells it apart from an outage)', async () => {
  const r = await call(routes(), 'POST', '/api/auth/login', { email: 'nobody@example.com', password: 'wrongpass1' });
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.json.code, 'INVALID_CREDENTIALS');
});

test('generate: 12th free reply of the month returns usesRemaining 3 and plain labels', async () => {
  currentUser = { id: 3, email: 'a@example.com', plan: 'free', monthly_use_count: 11, total_replies: 11 };
  const r = await call(routes(), 'POST', '/api/generate', { messageText: 'Can we meet Thursday?', intent: 'accept' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.usesRemaining, 3);
  assert.strictEqual(r.json.intentLabel, 'Accept');
  assert.doesNotMatch(r.json.contextLabel, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});

test('paddle: the new $9/$69 price ids come from the environment and grant Pro', () => {
  const payments = require('../routes/payments');
  const data = (id) => ({ items: [{ price: { id } }], custom_data: { account_email: 'Buyer@Example.com' } });
  delete process.env.PADDLE_PRICE_PRO_MONTHLY; delete process.env.PADDLE_PRICE_PRO_ANNUAL;
  assert.strictEqual(payments.extract(data('pri_01newmonthly9')).plan, null);
  process.env.PADDLE_PRICE_PRO_MONTHLY = 'pri_01newmonthly9';
  process.env.PADDLE_PRICE_PRO_ANNUAL = 'pri_01newannual69';
  for (const id of ['pri_01newmonthly9', 'pri_01newannual69']) {
    const x = payments.extract(data(id));
    assert.deepStrictEqual([x.product, x.plan, x.email], ['replymind', 'pro', 'buyer@example.com']);
  }
  // existing $19 buyers keep Pro
  assert.strictEqual(payments.extract(data('pri_01kxcm80r76x68s6j9ca9sxezh')).plan, 'pro');
  process.env.PADDLE_PRICE_PRO_MONTHLY = 'not-a-price';
  assert.strictEqual(payments.extract(data('not-a-price')).plan, null);
});

test('server: /health with version, Sentry scrub drops body and auth', async () => {
  delete process.env.SENTRY_DSN;
  const { app, scrubSentryEvent } = require('../server');
  const h = await call(app, 'GET', '/health');
  assert.strictEqual(h.json.status, 'ok');
  assert.strictEqual(h.json.version, require('../package.json').version);
  assert.strictEqual(h.json.sentry, false);
  const ev = scrubSentryEvent({ user: { email: 'x@y.z' }, request: { data: { messageText: 'Hi Dana' }, cookies: { a: 1 }, headers: { authorization: 'Bearer t', 'user-agent': 'x' } } });
  assert.strictEqual(JSON.stringify(ev).includes('Hi Dana'), false);
  assert.strictEqual(ev.request.headers && ev.request.headers.authorization, undefined);
  assert.strictEqual(ev.user, undefined);
});
