// The Paddle webhook end to end: signature, Pro on and off, events of our other products, an unmapped price of ours.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');

const SECRET = 'pdl_ntfset_test', MONTHLY = 'pri_01testmonthly9', ANNUAL = 'pri_01testannual69';
process.env.PADDLE_WEBHOOK_SECRET = SECRET;
process.env.PADDLE_PRICE_PRO_MONTHLY = MONTHLY;
process.env.PADDLE_PRICE_PRO_ANNUAL = ANNUAL;
const calls = [];
let user = { id: 7, email: 'buyer@example.com' };
const dbPath = require.resolve(path.join(__dirname, '..', 'db', 'database.js'));
const fake = {
  getUserByEmail: async (e) => (user && user.email === e ? user : null),
  getTrialStatus: () => ({ isTrialActive: false }),
  setEntitlement: async (id, product, plan) => { calls.push(['plan', id, product, plan]); },
  setPendingUpgrade: async (email, plan, product) => { calls.push(['pending', email, plan, product]); },
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: new Proxy(fake, { get: (t, k) => (k in t ? t[k] : async () => null) }) };
const REPLYMIND = 'pro_01kpnyav8s2cfnbhx29sdmhe7w', PROFITNOD = 'pro_01m7wsvzqjb8amz8fwq6xk7r6x';

async function hook(event_type, data, { secret = SECRET } = {}) {
  const app = express();
  app.use('/api/payments/webhook', express.raw({ type: '*/*' }));
  app.use('/api/payments', require('../routes/payments'));
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const raw = JSON.stringify({ event_type, data }), ts = Math.floor(Date.now() / 1000);
    const h1 = crypto.createHmac('sha256', secret).update(`${ts}:${raw}`).digest('hex');
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/payments/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'paddle-signature': `ts=${ts};h1=${h1}` }, body: raw });
    return { status: res.status, json: await res.json() };
  } finally { srv.close(); }
}
const bought = (id, product_id = REPLYMIND, extra = {}) => ({ custom_data: { account_email: 'Buyer@Example.com', plan: 'pro' }, items: [{ price: { id, product_id } }], ...extra });
beforeEach(() => { calls.length = 0; user = { id: 7, email: 'buyer@example.com' }; });

test('both new prices turn Pro on for the account in the checkout', async () => {
  for (const id of [MONTHLY, ANNUAL]) {
    calls.length = 0;
    assert.strictEqual((await hook('subscription.activated', bought(id))).status, 200);
    assert.deepStrictEqual(calls, [['plan', 7, 'replymind', 'pro']]);
  }
});
test('a cancelled subscription goes back to free', async () => {
  assert.strictEqual((await hook('subscription.canceled', bought(ANNUAL))).status, 200);
  assert.deepStrictEqual(calls, [['plan', 7, 'replymind', 'free']]);
});
test('paid before the account exists: the upgrade waits for the sign-up', async () => {
  user = null;
  assert.strictEqual((await hook('transaction.completed', bought(MONTHLY))).status, 200);
  assert.deepStrictEqual(calls, [['pending', 'buyer@example.com', 'pro', 'replymind']]);
});
test('an event of another product of ours is acknowledged and changes nobody', async () => {
  const r = await hook('subscription.updated', bought('pri_01m8qt7fvqm3fd47ea517753wt', PROFITNOD, { status: 'canceled' }));
  assert.deepStrictEqual([r.status, r.json.ignored, calls.length], [200, 'other_product', 0]);
});
test('an unmapped price of ReplyMind still asks Paddle to try again', async () => {
  assert.strictEqual((await hook('subscription.activated', bought('pri_01notinthemap'))).status, 500);
  assert.strictEqual((await hook('subscription.activated', { items: [{ price: { id: 'pri_01noproduct' } }] })).status, 500);
  assert.strictEqual(calls.length, 0);
});
test('a wrong signature changes nobody', async () => {
  assert.strictEqual((await hook('subscription.activated', bought(MONTHLY), { secret: 'other' })).status, 401);
  assert.strictEqual(calls.length, 0);
});
