// lib/sentryScrub.js — what a ReplyMind server crash report may carry.
//
// The server handles the emails people answer, their sign-in and payment
// webhooks. A report keeps only: the error type, a scrubbed message, our stack
// frames, the HTTP method and the path. Everything else is dropped: request
// bodies, query strings, cookies, every header except content-type, the user,
// breadcrumbs (console lines can hold customer emails), local variables.
// Messages lose email addresses, quoted text (Node's JSON errors quote the
// body they failed on), bearer/JWT tokens and API keys.

const EMAIL = /[^\s<>"'@(),;:]+@[^\s<>"'@(),;:]+\.[a-z]{2,}/gi;
const QUOTED = /"[^"]*"|'[^']*'|`[^`]*`|“[^”]*”/g;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g;
const BEARER = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const KEYS = /\b(sk|pk|rk|pdl|pri|ntn|sntry[a-z]?|whsec|ghp|xox[a-z])[-_][A-Za-z0-9_-]{8,}\b/gi;
const LONG_HEX = /\b[0-9a-f]{32,}\b/gi;
const SAFE_HEADERS = new Set(['content-type']);

function scrubText(s, max = 300) {
  return String(s == null ? '' : s)
    .replace(QUOTED, '[text]')
    .replace(JWT, '[token]')
    .replace(BEARER, '$1 [token]')
    .replace(KEYS, '[key]')
    .replace(EMAIL, '[email]')
    .replace(LONG_HEX, '[hex]')
    .slice(0, max);
}

function pathOnly(u) {
  if (!u) return undefined;
  try { const x = new URL(u, 'http://x'); return (/^https?:/.test(u) ? x.origin : '') + x.pathname; } catch (e) { return undefined; }
}

function scrubRequest(req) {
  if (!req) return undefined;
  const out = {};
  if (req.method) out.method = String(req.method).slice(0, 10);
  const url = pathOnly(req.url);
  if (url) out.url = url;
  const headers = {};
  for (const [k, v] of Object.entries(req.headers || {})) if (SAFE_HEADERS.has(String(k).toLowerCase())) headers[k] = String(v).slice(0, 80);
  if (Object.keys(headers).length) out.headers = headers;
  return out;
}

function scrubFrames(st) {
  (st && st.frames || []).forEach(f => { delete f.vars; });
}

function scrubSentryEvent(event) {
  if (!event || typeof event !== 'object') return event;
  delete event.user;
  delete event.server_name;
  delete event.modules;
  event.breadcrumbs = [];
  if (event.request) event.request = scrubRequest(event.request);
  if (event.message) event.message = typeof event.message === 'string' ? scrubText(event.message) : { message: scrubText(event.message.message || event.message.formatted || '') };
  if (event.logentry) event.logentry = { message: scrubText(event.logentry.message || event.logentry.formatted || '') };
  (event.exception && event.exception.values || []).forEach(v => {
    v.value = scrubText(v.value);
    scrubFrames(v.stacktrace);
  });
  (event.threads && event.threads.values || []).forEach(t => scrubFrames(t.stacktrace));
  event.extra = {};
  if (event.contexts) {
    // Keep only runtime/os/trace basics: no app state, no response bodies.
    const keep = {};
    for (const k of ['runtime', 'os', 'trace', 'app', 'device', 'culture']) if (event.contexts[k]) keep[k] = event.contexts[k];
    if (keep.trace) keep.trace = { trace_id: keep.trace.trace_id, span_id: keep.trace.span_id, op: keep.trace.op, status: keep.trace.status };
    event.contexts = keep;
  }
  if (event.spans) {
    // Transactions (only when SENTRY_TRACES_SAMPLE_RATE is set): names and timings only.
    event.spans = event.spans.map(s => ({ span_id: s.span_id, parent_span_id: s.parent_span_id, trace_id: s.trace_id, op: s.op, description: scrubText(pathOnly(s.description) || s.description, 120), start_timestamp: s.start_timestamp, timestamp: s.timestamp, status: s.status, origin: s.origin }));
  }
  if (event.transaction) event.transaction = scrubText(event.transaction, 120);
  return event;
}

// SDK integrations that could record prompts, replies or console lines.
const BLOCKED_INTEGRATIONS = /^(Console|OpenAI|Anthropic(_AI)?|GoogleGenAI|LangChain|LangGraph|VercelAI|LocalVariables(Async)?|Modules|ContextLines)$/i;

function sentryOptions(env = process.env, version = '0.0.0') {
  return {
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV || 'production',
    release: 'replymind-backend@' + version,
    sendDefaultPii: false,
    includeLocalVariables: false,
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,
    integrations: (defaults) => defaults.filter(i => !BLOCKED_INTEGRATIONS.test(i.name)),
    // Performance traces are off unless asked for; errors are what we need.
    tracesSampleRate: Number(env.SENTRY_TRACES_SAMPLE_RATE || 0),
    beforeSend: scrubSentryEvent,
    beforeSendTransaction: scrubSentryEvent,
  };
}

module.exports = { scrubSentryEvent, scrubText, sentryOptions, BLOCKED_INTEGRATIONS };

// report(err, area): send a caught server error to Sentry (scrubbed above).
// Routes catch their own errors and answer 500, so without this Sentry would
// only ever see the rare uncaught one. No-op when SENTRY_DSN is not set.
function report(err, area) {
  if (!process.env.SENTRY_DSN) return;
  try {
    const Sentry = require('@sentry/node');
    Sentry.withScope(scope => { scope.setTag('area', String(area || 'unknown')); Sentry.captureException(err); });
  } catch (e) { /* reporting must never break a request */ }
}

module.exports.report = report;
