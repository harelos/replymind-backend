// Tests for the admin password gate and the free monthly limit.
// Run: node --test test/
// The database, OpenAI and token check are replaced with stand-ins, so no
// network or Postgres is needed.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const OLD_FALLBACK = ['SECRET', '0123'].join(''); // the value that used to be built in

const dbPath = require.resolve(path.join(__dirname, '..', 'db', 'database.js'));
const tokenPath = require.resolve(path.join(__dirname, '..', 'middleware', 'validateToken.js'));
const openaiPath = require.resolve('openai');

let currentUser = null;
const fakeDb = {
  getAllUsers: async () => [{ id: 1, email: 'a@example.com' }],
  checkAndDowngradeTrial: async (u) => u,
  getTrialStatus: () => ({}),
  incrementUseCount: async () => 1,
  updateStreak: async () => 1,
  getUserById: async () => currentUser,
  logEvent: async () => {},
  logReplyChoice: async () => {},
  logGeneration: async () => {},
  addTokens: async () => {},
};
const fakeDbProxy = new Proxy(fakeDb, { get: (t, k) => (k in t ? t[k] : async () => null) });
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDbProxy };
require.cache[tokenPath] = { id: tokenPath, filename: tokenPath, loaded: true,
  exports: (req, res, next) => { req.user = currentUser; req.userId = currentUser.id; next(); } };
class FakeOpenAI {
  constructor() {
    this.chat = { completions: { create: async () => ({
      choices: [{ message: { content: 'Thanks, Thursday works.' } }],
      usage: { total_tokens: 10, prompt_tokens: 5, completion_tokens: 5 } }) } };
  }
}
require.cache[openaiPath] = { id: openaiPath, filename: openaiPath, loaded: true, exports: FakeOpenAI };
process.env.OPENAI_API_KEY = 'test';

const authRouter = require('../routes/auth');
const generateRouter = require('../routes/generate');

function serve() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api/generate', generateRouter);
  return new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function call(method, url, headers = {}, body) {
  const srv = await serve();
  try {
    const { port } = srv.address();
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method, headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  } finally { srv.close(); }
}

beforeEach(() => {
  delete process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_SECRET;
});

test('admin: no password configured -> 503, even with the old built-in value', async () => {
  const r = await call('GET', '/api/auth/admin/users', { 'x-admin-secret': OLD_FALLBACK });
  assert.strictEqual(r.status, 503);
});

test('admin: password set, old built-in value is refused', async () => {
  process.env.ADMIN_PASSWORD = 'a-new-long-password-for-tests';
  const r = await call('GET', '/api/auth/admin/users', { 'x-admin-secret': OLD_FALLBACK });
  assert.strictEqual(r.status, 403);
});

test('admin: missing or wrong header -> 403', async () => {
  process.env.ADMIN_PASSWORD = 'a-new-long-password-for-tests';
  assert.strictEqual((await call('GET', '/api/auth/admin/users')).status, 403);
  assert.strictEqual((await call('GET', '/api/auth/admin/users', { 'x-admin-secret': 'wrong' })).status, 403);
});

test('admin: right password -> 200 (ADMIN_PASSWORD and the older ADMIN_SECRET)', async () => {
  process.env.ADMIN_PASSWORD = 'a-new-long-password-for-tests';
  assert.strictEqual((await call('GET', '/api/auth/admin/users', { 'x-admin-secret': 'a-new-long-password-for-tests' })).status, 200);
  delete process.env.ADMIN_PASSWORD;
  process.env.ADMIN_SECRET = 'legacy-name-password';
  assert.strictEqual((await call('GET', '/api/auth/admin/users', { 'x-admin-secret': 'legacy-name-password' })).status, 200);
});

const gen = { messageText: 'Can we meet on Thursday to go over the proposal?', intent: 'accept' };

test('free plan: 15 replies a month, counted per month (not over the account lifetime)', async () => {
  // Used 40 replies over its lifetime, 3 this month: must still be allowed.
  currentUser = { id: 7, plan: 'free', use_count: 40, monthly_use_count: 3, total_replies: 40 };
  const ok = await call('POST', '/api/generate', {}, gen);
  assert.notStrictEqual(ok.json && ok.json.code, 'FREE_LIMIT_REACHED', JSON.stringify(ok.json));
  // 15 used this month: blocked.
  currentUser = { id: 7, plan: 'free', use_count: 15, monthly_use_count: 15, total_replies: 15 };
  const blocked = await call('POST', '/api/generate', {}, gen);
  assert.strictEqual(blocked.status, 403);
  assert.strictEqual(blocked.json.code, 'FREE_LIMIT_REACHED');
});
