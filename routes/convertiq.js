// routes/convertiq.js — ConvertIQ audit engine.
//
// Positioning note, because it drives every line below:
// A conversion score is a commodity. Five free tools give one away, and none of them
// get paid, because "add social proof" is worthless advice. ConvertIQ is only worth
// money if it does two things no generic tool does:
//
//   1. Judges the page against what ACTUALLY converted in DTC, not best practices.
//   2. Checks the page against THE AD that paid to send the traffic. The biggest leak
//      in DTC is the gap between the promise in the ad and what the page delivers, and
//      nobody audits it because nobody else asks for the ad.
//
// It also never returns a problem without the exact copy that fixes it.

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const OpenAI = require('openai');
const db = require('../db/database');
const optionalToken = require('../middleware/optionalToken');

// The key comes from the environment only (never from this file). The client is made on
// first use, so a server without the key still starts and answers /health.
let openai = null;
const ai = () => (openai = openai || new OpenAI({ apiKey: process.env.OPENAI_API_KEY }));
const MODEL = process.env.CONVERTIQ_MODEL || 'gpt-4o-mini';
const PRODUCT = 'convertiq';

// 19.12.2026: ConvertIQ is a free lead magnet for ProfitNod. Every audit is complete (all
// leaks, the replacement copy, the winners, the ad-to-page check), no account needed.
// The only limit: CONVERTIQ_FREE_PER_DAY audits a day per visitor (signed-in user, or
// IP when signed out; default 10) and CONVERTIQ_GLOBAL_PER_DAY for everyone together
// (default 400) so a scraper cannot run up the model bill. Paid Operator/Studio
// accounts from before keep unlimited audits.
const FREE_PER_DAY = () => Math.max(1, parseInt(process.env.CONVERTIQ_FREE_PER_DAY, 10) || 10);
const GLOBAL_PER_DAY = () => Math.max(1, parseInt(process.env.CONVERTIQ_GLOBAL_PER_DAY, 10) || 400);
const PAID = new Set(['operator', 'studio']);
const visitor = req => (req.userId ? 'u:' + req.userId
  : 'ip:' + crypto.createHash('sha256').update('convertiq|' + (req.ip || '')).digest('hex').slice(0, 32));
const nextUtcMidnight = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.toISOString(); };

// The Winner Index, encoded. These are the patterns that repeatedly won in real DTC
// media buying (hair, skin, supplements, apparel), not textbook CRO.
const WINNER_INDEX = `
WHAT ACTUALLY CONVERTS IN DTC (from tested, money-backed creative — treat as ground truth):

OFFER AND RISK
- The winner almost always carries an explicit risk reversal ABOVE the fold. "90-day money back, keep the bottle." Pages without it lose to pages with it, consistently.
- A named, time-bound result beats a feature. "See new growth in 8 weeks" beats "clinically formulated".
- Price anchoring beats a bare price. Show the compare-at, the per-day cost, or the bundle saving.

PROOF
- Specific proof beats volume of proof. One dated before/after with a real name outperforms a wall of 5-star stars.
- UGC-style proof (phone-shot, imperfect) outperforms studio proof on cold traffic.
- Third-party markers (as-seen-in, dermatologist-tested, ingredient sourcing) carry the cold-traffic objection.

THE FOLD
- Cold traffic decides in about 3 seconds. The fold must answer: what is it, who is it for, what changes, why believe you, what does it cost to try.
- A hero that names the PROBLEM outperforms a hero that names the product.
- One primary CTA. A second competing CTA above the fold reliably drops conversion.

FRICTION
- Every extra form field, every "create an account", every surprise at checkout is a leak.
- Shipping cost revealed late is the single most common abandonment cause in DTC.
- Mobile is where the money is. If the CTA is below the fold on a 375px screen, it is broken.

THE AD-TO-PAGE GAP (the leak nobody audits)
- The visitor arrives holding the promise the ad made. If the page does not repeat that promise in the first screen, in the same words, they bounce, and the click is wasted spend.
- Mismatch of MECHANISM (ad sells a peptide, page sells a routine), of OFFER (ad says 50% off, page says 20%), or of AUDIENCE (ad targets postpartum hair loss, page speaks to everyone) all destroy the click.
`;

const SYSTEM = `You are a direct-response CRO operator who has spent real money buying DTC traffic and has the losing tests to prove it. You are not a consultant and you do not speak in best practices.

Rules, absolutely non-negotiable:
- NEVER give generic advice. "Add social proof", "improve your CTA", "make it above the fold" are worthless and you refuse to write them.
- Every leak you name must state the SPECIFIC thing on THIS page that is wrong, why it costs money on cold paid traffic, and the EXACT COPY to replace it with. Write the replacement copy for them. Do not describe it.
- Quantify. Rank leaks by how much revenue they cost, not by how easy they are to fix.
- If the page is good at something, say so briefly and move on. Do not pad.
- Write like a person, not a report generator. No corporate filler.

${WINNER_INDEX}

Return ONLY valid JSON in exactly this shape:
{
  "score": <0-100 integer, honest, most DTC pages are 40-65>,
  "verdict": "<one blunt sentence a founder would repeat to their partner>",
  "breakdown": { "offer": <0-100>, "proof": <0-100>, "fold": <0-100>, "friction": <0-100>, "mobile": <0-100> },
  "leaks": [
    {
      "title": "<short, specific to this page>",
      "severity": "critical" | "major" | "minor",
      "costsYou": "<why this specifically bleeds money on paid traffic>",
      "found": "<the exact text/element you found on the page>",
      "fix": "<the exact replacement copy, ready to paste. Write it.>",
      "winner": "<what the pages that beat them do instead. Be concrete.>"
    }
  ],
  "adCongruence": {
    "checked": <true|false>,
    "score": <0-100>,
    "verdict": "<what the ad promised vs what the page delivers>",
    "gaps": ["<specific broken promise>"]
  },
  "quickWin": "<the single change to make in the next 10 minutes>"
}`;

function buildPrompt({ pageData, ad, brand, metrics }) {
  const p = [];
  p.push('AUDIT THIS PAGE.\n');
  p.push('URL: ' + (pageData.url || 'unknown'));
  p.push('TITLE: ' + (pageData.title || ''));
  if (brand) p.push('BRAND / PRODUCT CONTEXT: ' + brand);
  if (metrics && (metrics.visitors || metrics.aov || metrics.cr)) {
    p.push(`THEIR NUMBERS: ~${metrics.visitors || '?'} visitors/mo, AOV $${metrics.aov || '?'}, current CR ${metrics.cr || '?'}%`);
  }
  p.push('\n--- WHAT IS ON THE PAGE ---');
  p.push('HEADINGS:\n' + (pageData.headings || []).slice(0, 25).join('\n'));
  p.push('\nCTAs:\n' + (pageData.ctas || []).slice(0, 20).join('\n'));
  p.push('\nBODY COPY (truncated):\n' + String(pageData.text || '').slice(0, 6000));
  if (pageData.images) p.push('\nIMAGE ALT TEXT: ' + (pageData.images || []).slice(0, 15).join(' | '));
  if (pageData.forms) p.push('\nFORM FIELDS: ' + (pageData.forms || []).join(', '));
  if (pageData.price) p.push('\nPRICE SIGNALS: ' + pageData.price);

  if (ad && ad.trim()) {
    p.push('\n--- THE AD THAT PAID FOR THIS CLICK ---');
    p.push(ad.trim());
    p.push('\nAudit the AD-TO-PAGE CONGRUENCE. The visitor arrived holding the promise in that ad. Does the first screen of this page repeat that promise, in those words, with that offer, to that audience? Every gap is wasted ad spend. Set adCongruence.checked = true.');
  } else {
    p.push('\nNo ad supplied, so set adCongruence.checked = false and adCongruence.score = 0.');
  }
  return p.join('\n');
}

// Honest money maths. If they give us their numbers we compute the leak from THEIR
// traffic. If they do not, we return null rather than inventing a number, because a
// made-up dollar figure is exactly the kind of thing that gets a tool distrusted.
function estimateLeak(score, metrics) {
  if (!metrics || !metrics.visitors || !metrics.aov) return null;
  const visitors = Number(metrics.visitors);
  const aov = Number(metrics.aov);
  const currentCr = Number(metrics.cr) || 1.5;
  if (!visitors || !aov) return null;

  // A page scoring 85+ is broadly doing the right things. The gap to 85 is the
  // recoverable headroom. Cap the claimed lift at a believable 60% relative.
  const headroom = Math.max(0, 85 - score) / 85;
  const liftPct = Math.min(0.6, headroom * 0.6);
  const recoveredCr = currentCr * (1 + liftPct);
  const extraOrders = visitors * ((recoveredCr - currentCr) / 100);
  return Math.round(extraOrders * aov);
}

function cleanPageData(p) {
  if (!p || typeof p !== 'object' || typeof p.text !== 'string' || !p.text.trim()) return null;
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
  const list = (v, n, m) => (Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, n).map(x => x.slice(0, m)) : []);
  return {
    url: str(p.url, 2000), title: str(p.title, 300), text: str(p.text, 9000), price: str(p.price, 500), fold: str(p.fold, 3000),
    headings: list(p.headings, 30, 200), ctas: list(p.ctas, 25, 80), images: list(p.images, 20, 120), forms: list(p.forms, 20, 60),
  };
}

router.post('/audit', optionalToken, async (req, res) => {
  const pageData = cleanPageData((req.body || {}).pageData);
  if (!pageData) return res.status(400).json({ error: 'No page content supplied.', code: 'NO_PAGE_DATA' });
  const { ad, brand, metrics } = req.body || {};

  const plan = req.userId ? await db.getEntitlement(req.userId, PRODUCT).catch(() => 'free') : 'free';
  const unlimited = PAID.has(plan);
  const who = visitor(req);
  const perDay = FREE_PER_DAY();
  let claimed = [];
  const release = () => Promise.all(claimed.map(w => db.releaseAuditSlot(w).catch(() => {})));

  try {
    if (!unlimited) {
      const n = await db.claimAuditSlot(who, perDay);
      if (n === null) {
        return res.status(429).json({ error: `That's today's ${perDay} free audits. More tomorrow.`, code: 'DAILY_LIMIT',
          limit: perDay, used: perDay, resetsAt: nextUtcMidnight() });
      }
      claimed.push(who);
      const all = await db.claimAuditSlot('all', GLOBAL_PER_DAY());
      if (all === null) {
        await release();
        return res.status(503).json({ error: 'ConvertIQ is very busy today. Try again in a few hours.', code: 'BUSY' });
      }
      claimed.push('all');
    }
    if (!process.env.OPENAI_API_KEY) {
      await release();
      return res.status(503).json({ error: 'Audits are paused for maintenance. Try again soon.', code: 'NOT_CONFIGURED' });
    }

    const adText = typeof ad === 'string' && ad.trim() ? ad.slice(0, 3000) : null;
    const completion = await ai().chat.completions.create({
      model: MODEL,
      response_format: { type: 'json_object' },
      temperature: 0.4,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: buildPrompt({ pageData, ad: adText, brand: typeof brand === 'string' ? brand.slice(0, 500) : null, metrics }) },
      ],
    });

    let result;
    try { result = JSON.parse(completion.choices[0].message.content); } catch (_) { result = null; }
    if (!result || typeof result !== 'object') {
      await release();
      return res.status(502).json({ error: 'The audit came back garbled. Run it again, it will not count.', code: 'AUDIT_FAILED' });
    }

    result.leaks = Array.isArray(result.leaks) ? result.leaks : [];
    result.totalLeaks = result.leaks.length;
    result.lockedLeaks = 0;
    result.monthlyLeak = estimateLeak(result.score, metrics);
    result.plan = plan;
    const used = unlimited ? null : await db.auditsToday(who).catch(() => null);
    result.auditsPerDay = unlimited ? null : perDay;
    result.auditsUsedToday = used;
    result.auditsLeftToday = unlimited || used === null ? null : Math.max(0, perDay - used);

    await db.saveAudit(req.userId || null, pageData.url || '', result.score || 0, result.monthlyLeak || 0).catch(() => {});
    if (req.userId) {
      await db.logEvent(req.userId, 'convertiq_audit', { url: pageData.url, score: result.score, plan, ad: !!adText }).catch(() => {});
    }
    res.json(result);
  } catch (err) {
    await release();
    console.error('convertiq/audit', err && err.message);
    res.status(500).json({ error: 'Audit failed. It did not count. Try again.', code: 'AUDIT_FAILED' });
  }
});

router.get('/me', optionalToken, async (req, res) => {
  try {
    const plan = req.userId ? await db.getEntitlement(req.userId, PRODUCT) : 'free';
    const unlimited = PAID.has(plan);
    const used = await db.auditsToday(visitor(req));
    res.json({
      plan,
      signedIn: !!req.userId,
      features: { auditsPerDay: unlimited ? null : FREE_PER_DAY(), adCongruence: true, rewrite: true, competitor: true, whiteLabel: plan === 'studio' },
      auditsUsedToday: used,
      auditsLeftToday: unlimited ? null : Math.max(0, FREE_PER_DAY() - used),
      history: req.userId ? await db.getAudits(req.userId, 10) : [],
    });
  } catch (err) {
    console.error('convertiq/me', err && err.message);
    res.status(500).json({ error: 'Could not read usage.', code: 'ME_FAILED' });
  }
});

module.exports = router;
