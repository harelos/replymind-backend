require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { initDB } = require('./db/database');

const path = require('path');
const Sentry = require("@sentry/node");
const { nodeProfilingIntegration } = require("@sentry/profiling-node");

// Sentry: on when SENTRY_DSN is set in the environment (Railway variables).
// Request bodies carry the email being answered, so they never leave:
// sendDefaultPii off and beforeSend drops body, cookies and auth headers.
const PKG_VERSION = require('./package.json').version;
function scrubSentryEvent(event) {
  if (event.request) {
    delete event.request.data;
    delete event.request.cookies;
    if (event.request.headers) {
      delete event.request.headers.authorization;
      delete event.request.headers.cookie;
    }
  }
  delete event.user;
  return event;
}
if (process.env.SENTRY_DSN) {
  try {
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'production',
      release: 'replymind-backend@' + PKG_VERSION,
      sendDefaultPii: false,
      integrations: [nodeProfilingIntegration()],
      tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE || 0.05),
      profilesSampleRate: Number(process.env.SENTRY_PROFILES_SAMPLE_RATE || 0),
      beforeSend: scrubSentryEvent,
    });
  } catch (e) {
    console.warn('Sentry init skipped:', e.message);
  }
}

const app = express();

// Cross-origin: the extensions and the sites call this API from their own origins.
app.set('trust proxy', 1); // one hop: Cloudflare Tunnel / Railway edge, so req.ip is the visitor
app.use(cors());

// Paddle webhook needs the RAW body for signature verification, so parse it as a
// Buffer for that path only, BEFORE the JSON parser consumes the stream.
app.use('/api/payments/webhook', express.raw({ type: '*/*', limit: '256kb' }));

// ConvertIQ sends the page it audits (up to ~9 KB of text plus headings and CTAs): its own,
// larger limit. Everything else keeps 10 KB.
app.use('/api/convertiq', express.json({ limit: '64kb' }));
app.use(express.json({ limit: '10kb' }));

// Serve admin panel (no-cache so updates render immediately)
app.use('/admin', express.static(path.join(__dirname, 'admin'), {
  etag: false,
  lastModified: false,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  }
}));

// Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/generate', require('./routes/generate'));
app.use('/api/payments', require('./routes/payments'));
app.use('/api/convertiq', require('./routes/convertiq'));
app.use('/api/leads', require('./routes/leads'));

// Health check
// Health check: the extension's outage message and any uptime monitor read this.
// { ok, service, uptime } is what the uptime monitor reads; 503 when the database is unreachable.
const STARTED_AT = Date.now();
app.get('/health', async (req, res) => {
  let db = 'up';
  try { await require('./db/database').ping(); } catch (e) { db = 'down'; }
  const ok = db === 'up';
  res.status(ok ? 200 : 503).json({
    ok, status: ok ? 'ok' : 'degraded', service: 'replymind-backend', serves: ['replymind', 'convertiq'],
    uptime: Math.round((Date.now() - STARTED_AT) / 1000), version: PKG_VERSION, sentry: Boolean(process.env.SENTRY_DSN), db,
  });
});
app.get('/api/health', (req, res) => res.redirect(307, '/health'));

// 404
app.use((req, res) => res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' }));

// Sentry v8+ Error Handler
if (process.env.SENTRY_DSN && typeof Sentry.setupExpressErrorHandler === 'function') {
  Sentry.setupExpressErrorHandler(app);
}

// Global error handler
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 3000;

module.exports = { app, scrubSentryEvent };

async function start() {
  // The database may still be starting (one compose up): try for about a minute.
  for (let i = 1; ; i++) {
    try { await initDB(); break; } catch (e) {
      if (i >= 30) throw e;
      console.log('waiting for the database (' + i + '): ' + e.message);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ReplyMind backend running on port ${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
  });
}

if (require.main === module) start().catch(err => {
  console.error('Failed to start server:', err.message);
  console.error(err.stack);
  process.exit(1);
});