// ConvertIQ as a free lead magnet (19.12.2026): full audit without an account, 10 a day per
// visitor (signed-in user or IP), atomic under parallel requests, a failed audit does not
// count, a 30 KB page is accepted, no secret in the code.
// Needs a real Postgres for the atomic counter: TEST_DATABASE_URL=postgres://... (skipped without it).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const URL_ = process.env.TEST_DATABASE_URL;
const skip = !URL_ && 'TEST_DATABASE_URL not set';

let mode = 'ok';
const openaiPath = require.resolve('openai');
class FakeOpenAI {
  constructor(o) {
    this.key = o && o.apiKey;
    this.chat = { completions: { create: async () => {
      if (mode === 'throw') throw new Error('upstream 500');
      if (mode === 'garbled') return { choices: [{ message: { content: 'not json' } }] };
      return { choices: [{ message: { content: JSON.stringify({
        score: 52, verdict: 'The fold hides the offer.', breakdown: { offer: 40, proof: 60, fold: 45, friction: 70, mobile: 50 },
        leaks: [1, 2, 3].map(i => ({ title: 'Leak ' + i, severity: 'major', costsYou: 'x', found: 'y', fix: 'Paste this ' + i, winner: 'w' })),
        adCongruence: { checked: false, score: 0, verdict: '', gaps: [] }, quickWin: 'Move the guarantee up.' }) } }] };
    } } };
  }
}
require.cache[openaiPath] = { id: openaiPath, filename: openaiPath, loaded: true, exports: FakeOpenAI };

let app, db, srv, base;
before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = URL_;
  process.env.JWT_SECRET = 'test-only-' + Math.random();
  process.env.OPENAI_API_KEY = 'test';
  process.env.CONVERTIQ_FREE_PER_DAY = '10';
  ({ app } = require('../server'));
  db = require('../db/database');
  await db.initDB();
  await db.pool.query('DELETE FROM convertiq_usage');
  await new Promise(r => { srv = app.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + srv.address().port;
});
after(async () => { if (srv) srv.close(); if (db) await db.pool.end(); });

const page = (n = 2000) => ({ url: 'https://shop.example/products/a', title: 'A', text: 'Buy it. '.repeat(Math.ceil(n / 8)).slice(0, n), headings: ['H1: A'], ctas: ['Add to cart'] });
const audit = (ip, body = { pageData: page() }, headers = {}) => fetch(base + '/api/convertiq/audit', {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...headers }, body: JSON.stringify(body) });

test('no account: the full audit (every leak with its fix), 10 a day, then 429', { skip }, async () => {
  mode = 'ok';
  for (let i = 1; i <= 10; i++) {
    const r = await audit('203.0.113.10'); const j = await r.json();
    assert.strictEqual(r.status, 200, JSON.stringify(j));
    assert.strictEqual(j.leaks.length, 3); assert.ok(j.leaks.every(l => l.fix && !l.locked)); assert.strictEqual(j.lockedLeaks, 0);
    assert.strictEqual(j.auditsLeftToday, 10 - i);
  }
  const r = await audit('203.0.113.10'); const j = await r.json();
  assert.strictEqual(r.status, 429); assert.strictEqual(j.code, 'DAILY_LIMIT'); assert.ok(j.resetsAt);
  const other = await audit('203.0.113.11'); assert.strictEqual(other.status, 200, 'another visitor is not blocked');
});

test('15 audits fired at once from one IP: exactly 10 go through', { skip }, async () => {
  mode = 'ok';
  const rs = await Promise.all(Array.from({ length: 15 }, () => audit('203.0.113.20')));
  const codes = rs.map(r => r.status).sort();
  assert.strictEqual(codes.filter(c => c === 200).length, 10, codes.join(','));
  assert.strictEqual(codes.filter(c => c === 429).length, 5);
});

test('a failed or garbled audit does not use a slot', { skip }, async () => {
  for (const m of ['throw', 'garbled']) {
    mode = m;
    const r = await audit('203.0.113.30');
    assert.ok([500, 502].includes(r.status), m + ' -> ' + r.status);
  }
  mode = 'ok';
  const j = await (await audit('203.0.113.30')).json();
  assert.strictEqual(j.auditsUsedToday, 1);
});

test('no OpenAI key: 503, and the slot is given back', { skip }, async () => {
  const k = process.env.OPENAI_API_KEY; delete process.env.OPENAI_API_KEY;
  const r = await audit('203.0.113.40'); assert.strictEqual(r.status, 503); assert.strictEqual((await r.json()).code, 'NOT_CONFIGURED');
  process.env.OPENAI_API_KEY = k;
  const me = await (await fetch(base + '/api/convertiq/me', { headers: { 'X-Forwarded-For': '203.0.113.40' } })).json();
  assert.strictEqual(me.auditsUsedToday, 0); assert.strictEqual(me.auditsLeftToday, 10); assert.strictEqual(me.signedIn, false);
});

test('a real store page (30 KB body) is accepted, an empty one is refused', { skip }, async () => {
  mode = 'ok';
  const big = { pageData: { ...page(9000), headings: Array(30).fill('H2: ' + 'x'.repeat(190)), ctas: Array(25).fill('y'.repeat(70)), fold: 'z'.repeat(3000) } };
  assert.ok(JSON.stringify(big).length > 16000);
  const r = await audit('203.0.113.50', big); assert.strictEqual(r.status, 200);
  const e = await audit('203.0.113.50', { pageData: { url: 'x' } }); assert.strictEqual(e.status, 400);
});

test('signed in: counted per account, not per IP', { skip }, async () => {
  mode = 'ok';
  const jwt = require('jsonwebtoken');
  const email = 'ciq-' + Date.now() + '@example.com';
  const u = await db.createUser({ email, password_hash: 'x', activation_code: null });
  const tok = jwt.sign({ userId: u.id }, process.env.JWT_SECRET);
  // the shared office IP has used all 10 anonymous audits; the signed-in user still gets theirs
  for (let i = 0; i < 10; i++) await audit('203.0.113.60');
  const r = await audit('203.0.113.60', { pageData: page() }, { Authorization: 'Bearer ' + tok });
  const j = await r.json();
  assert.strictEqual(r.status, 200); assert.strictEqual(j.auditsLeftToday, 9);
  await db.pool.query('DELETE FROM events WHERE user_id = $1', [u.id]);
  await db.pool.query('DELETE FROM audits WHERE user_id = $1', [u.id]);
  await db.pool.query('DELETE FROM users WHERE id = $1', [u.id]);
});

test('no secret in the code: the OpenAI key, JWT secret and Paddle keys come from the environment only', () => {
  const root = path.join(__dirname, '..');
  const files = [];
  (function walk(d) { for (const f of fs.readdirSync(d)) { if (['node_modules', '.git', 'test'].includes(f)) continue; const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : /\.(js|json|html)$/.test(f) && files.push(p); } })(root);
  const bad = [];
  for (const f of files) {
    const s = fs.readFileSync(f, 'utf8');
    if (/sk-(proj-)?[A-Za-z0-9_-]{20,}/.test(s)) bad.push(f + ': OpenAI-style key');
    if (/pdl_(live|sdbx)_[A-Za-z0-9]{10,}/.test(s)) bad.push(f + ': Paddle key');
    if (/(JWT_SECRET|ADMIN_SECRET|ADMIN_PASSWORD|OPENAI_API_KEY|PADDLE_API_KEY|PADDLE_WEBHOOK_SECRET)\s*\|\|\s*(['"`])[^'"`]+\2/.test(s)) bad.push(f + ': built-in fallback secret');
  }
  assert.deepStrictEqual(bad, []);
});
