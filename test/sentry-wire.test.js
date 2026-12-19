// The server's crash reports, end to end: real server, real Sentry SDK, a fake
// Sentry ingest that keeps every byte. Fails if any private value leaves.
// Run: npm test   (no network, no Postgres)
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const zlib = require('node:zlib');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SECRETS = {
  email: 'jane.private@example.com',
  buyer: 'buyer.private@example.com',
  password: 'Hunter2-Secret-Pass!',
  admin: 'ADMIN-SEKRET-77aa88bb',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOjd9.c2lnbmF0dXJlc2lnbmF0dXJl',
  query: 'qtoken991122',
  openaiKey: 'sk-proj-ABCDEFGHIJKLMNOP1234567890',
  emailText: 'Hi Dana, can we move our dentist appointment to Thursday',
  note: 'Dana prefers mornings, husband Avi',
};

function fakeIngest() {
  const bodies = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      let buf = Buffer.concat(chunks);
      if (/gzip/.test(req.headers['content-encoding'] || '')) buf = zlib.gunzipSync(buf);
      bodies.push(req.url + '\n' + JSON.stringify(req.headers) + '\n' + buf.toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, bodies, port: srv.address().port })));
}

test('server crash reports reach Sentry with zero email text, emails, passwords or tokens', async () => {
  const ing = await fakeIngest();
  const env = { ...process.env, SENTRY_DSN: `http://0123456789abcdef0123456789abcdef@127.0.0.1:${ing.port}/42`, NODE_ENV: 'test', DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x', HARNESS_SECRETS: JSON.stringify(SECRETS), JWT_SECRET: 'x'.repeat(40) };
  const child = spawn(process.execPath, [path.join(__dirname, 'fixtures', 'sentry-harness.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  const code = await new Promise(r => child.on('exit', r));
  ing.srv.close();
  assert.strictEqual(code, 0, out);
  assert.match(out, /STATUSES \[500,500\]/, out);
  const all = ing.bodies.join('\n');
  const events = ing.bodies.filter(b => /"type":"event"/.test(b));
  assert.ok(events.length >= 2, 'expected at least 2 error events, got ' + events.length + '\n' + all.slice(0, 500));
  assert.match(all, /"area":"login"/);
  assert.match(all, /"area":"generate"/);
  const leaks = Object.entries(SECRETS).flatMap(([k, v]) => [v, ...String(v).split(/[ ,]+/).filter(w => w.length >= 5 && !/^(appointment|Thursday|mornings|husband)$/.test(w) ? false : w.length >= 9)].filter(x => typeof x === 'string' && all.includes(x)).map(x => k + ': ' + x));
  // Whole values, and the distinctive pieces of the email text.
  for (const piece of ['dentist appointment', 'Hi Dana', 'husband Avi', 'Dana Levi', 'jane.private', 'buyer.private', 'Hunter2', 'SEKRET', 'qtoken', 'sk-proj', 'eyJhbGci']) {
    if (all.includes(piece)) leaks.push('piece: ' + piece);
  }
  assert.deepStrictEqual(leaks, [], 'leaked into Sentry:\n' + leaks.join('\n'));
  // What it does keep: the error type, the path and the method.
  assert.match(all, /\/api\/auth\/login/);
  assert.match(all, /"method":"POST"/);
});
