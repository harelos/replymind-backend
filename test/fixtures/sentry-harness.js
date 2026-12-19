// Child process for test/sentry-wire.test.js: the real server + real Sentry SDK,
// with stand-ins for Postgres and OpenAI that fail the way real ones do,
// carrying the kind of private text a real failure can carry.
const path = require('node:path');
const http = require('node:http');
const SECRET = JSON.parse(process.env.HARNESS_SECRETS);
const dbPath = require.resolve(path.join(__dirname, '..', '..', 'db', 'database.js'));
const tokenPath = require.resolve(path.join(__dirname, '..', '..', 'middleware', 'validateToken.js'));
const openaiPath = require.resolve('openai');
const user = { id: 7, email: SECRET.email, plan: 'pro', monthly_use_count: 1, total_replies: 1 };
const fakeDb = {
  getUserByEmail: async () => { throw new Error(`duplicate key value violates unique constraint "users_email_key" Key (email)=(${SECRET.email}) already exists`); },
  getUserById: async () => user,
  checkAndDowngradeTrial: async (u) => u,
  getTrialStatus: () => ({}),
  initDB: async () => {},
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: new Proxy(fakeDb, { get: (t, k) => (k in t ? t[k] : async () => null) }) };
require.cache[tokenPath] = { id: tokenPath, filename: tokenPath, loaded: true, exports: (req, res, next) => { req.user = user; req.userId = user.id; next(); } };
class FakeOpenAI { constructor() { this.chat = { completions: { create: async () => { throw new Error(`400 Invalid prompt: "${SECRET.emailText}" key ${SECRET.openaiKey}`); } } }; } }
require.cache[openaiPath] = { id: openaiPath, filename: openaiPath, loaded: true, exports: FakeOpenAI };
process.env.OPENAI_API_KEY = SECRET.openaiKey;

const Sentry = require('@sentry/node');
const { app } = require('../../server');
console.log('paddle_plan_activated', JSON.stringify({ email: SECRET.buyer, product: 'replymind', plan: 'pro' }));

const srv = app.listen(0, '127.0.0.1', async () => {
  const port = srv.address().port;
  const send = (method, p, body, headers = {}) => new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : '';
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.end(data);
  });
  const statuses = [];
  statuses.push(await send('POST', '/api/auth/login?token=' + SECRET.query, { email: SECRET.email, password: SECRET.password }, { authorization: 'Bearer ' + SECRET.jwt, 'x-admin-secret': SECRET.admin, cookie: 'sid=' + SECRET.query }));
  statuses.push(await send('POST', '/api/generate', { messageText: SECRET.emailText + ' — from Dana Levi', intent: 'accept', customPrompt: SECRET.note }, { authorization: 'Bearer ' + SECRET.jwt }));
  await Sentry.flush(5000);
  console.log('STATUSES ' + JSON.stringify(statuses));
  srv.close(); process.exit(0);
});
