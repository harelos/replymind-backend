const express = require('express');
const router = express.Router();
const OpenAI = require('openai');
const db = require('../db/database');
const { report } = require('../lib/sentryScrub');
const validateToken = require('../middleware/validateToken');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const { ALL_INTENTS, PLAN_LIMITS, MINUTES_SAVED_PER_REPLY, DIRECTION_INTENT } = require('../config/plans');
const { antiSlop } = require('../lib/antiSlopFilter');
const { voiceRules, ANTI_SLOP_PROMPT, lengthGuide: lengthFor, cleanDirection, cleanMemory } = require('../lib/voiceRules');

const INTENT_PROMPTS = {
  accept: 'Write a positive, confirming reply that agrees to or accepts what was proposed in the message.',
  decline: 'Write a polite, professional rejection/decline. Be kind but clear. Offer a brief reason if appropriate.',
  maybe: 'Write a reply that expresses interest but asks for time to consider. Don\'t commit but don\'t close the door.',
  schedule: 'Write a reply that proposes scheduling a meeting or call. Suggest 2-3 potential time slots or ask for their availability.',
  delegate: 'Write a reply that redirects to another person. Use "[Name/Role]" as a placeholder for the person to forward to. Explain why you\'re connecting them.',
  ask_info: 'Write a reply that asks for more information or clarification before making a decision. Be specific about what you need.',
  check_in: 'Write a friendly follow-up/check-in reply. Reference the previous conversation naturally and ask for an update without being pushy.',
  negotiate: 'Write a reply that proposes adjusted terms, pricing, or conditions. Be professional and collaborative, not adversarial. Acknowledge the original offer and present a counter.',
  thank_you: 'Write a warm, genuine thank-you reply. Reference specifically what you are grateful for. Keep it personal and sincere, not generic.',
  apologize: 'Write a professional apology that takes ownership. Acknowledge the issue, express regret, and offer a concrete next step to make it right.',
  introduce: 'Write a reply that introduces or connects two parties. Explain briefly why the connection is valuable for both sides. Use "[Name]" as placeholder if needed.',
  custom: '', // Will be filled from user\'s custom prompt
  direction: '' // v2.3.0: the 3-word bar; filled from customPrompt, every plan
};

// Plain labels: the extension's whole claim is that replies do not read as
// generated, and emoji UI furniture is the loudest tell.
const INTENT_LABELS = {
  accept: 'Accept', decline: 'Decline', maybe: 'Maybe',
  schedule: 'Schedule', delegate: 'Delegate', ask_info: 'More info',
  check_in: 'Check in', negotiate: 'Negotiate', thank_you: 'Thank you',
  apologize: 'Apologise', introduce: 'Introduce', custom: 'Custom',
  direction: 'Your words'
};

function detectContext(text) {
  const t = text.toLowerCase();
  if (/pricing|price|cost|quote|proposal|demo|interested in|tell me more|how much/.test(t)) return 'sales_inquiry';
  if (/unhappy|disappointed|refund|cancel|complaint|wrong|broken|issue|problem|frustrated/.test(t)) return 'complaint';
  if (/partner|supplier|vendor|wholesale|bulk|distribute|collaborate|opportunity/.test(t)) return 'vendor_outreach';
  if (/following up|just checking|circling back|any update|heard back|last email/.test(t)) return 'lead_followup';
  return 'general';
}

function contextLabel(context) {
  return {
    sales_inquiry: 'Sales inquiry',
    complaint: 'Complaint',
    vendor_outreach: 'Vendor outreach',
    lead_followup: 'Follow-up',
    general: 'General'
  }[context] || 'General';
}

// The system prompt (v2.3.0): measured voice as hard rules first, brevity by
// default, the anti-slop list, then the intent or the person's own words.
function buildSystemPrompt({ toneProfile, intent, customPrompt, direction, replyLength, detectedContext, voiceTraits, contactMemory, antiSlopOn }) {
  const rules = voiceRules(voiceTraits);
  const tone = toneProfile && toneProfile.trim() ? toneProfile.trim().slice(0, 1500) : '';
  const memory = cleanMemory(contactMemory);

  let intentInstruction = INTENT_PROMPTS[intent];
  if (intent === 'custom' && customPrompt) intentInstruction = String(customPrompt).slice(0, 200);
  if (intent === DIRECTION_INTENT) intentInstruction = `The sender told you what to say, in their own few words: "${direction}". Write the reply that does exactly that. Do not add offers, dates, numbers or promises they did not give.`;

  const parts = ['You write email replies for one person, in their voice. The recipient must not be able to tell a tool wrote it.'];
  if (rules.text) parts.push(`THEIR VOICE, MEASURED FROM THEIR OWN EMAILS (hard rules, follow every one):\n${rules.text}`);
  if (tone) parts.push(`STYLE NOTES: "${tone}"`);
  if (!rules.text && !tone) parts.push('Tone: plain, warm and direct.');
  if (memory) parts.push(`WHAT THEY REMEMBER ABOUT THIS RECIPIENT${memory.name ? ` (${memory.name})` : ''}: "${memory.note}". Follow it.`);
  parts.push(`INTENT: ${intentInstruction}`);
  parts.push(`RULES:
1. Reply in the SAME LANGUAGE as the original message. If the message is in Hebrew, reply in Hebrew. If in Spanish, reply in Spanish. Match the language exactly.
2. Length: ${lengthFor(replyLength)}.
3. Message context: ${detectedContext}.
4. Write exactly ONE reply. No subject line, no email headers.`);
  if (antiSlopOn) parts.push(`NEVER SOUND GENERATED:\n${ANTI_SLOP_PROMPT}`);
  parts.push(`Return ONLY a raw JSON object, no markdown, no backticks, no explanation:
{"text":"...","wordCount":N,"intent":"${intent}","language":"detected_language_code"}`);
  return parts.join('\n\n');
}

router.post('/', validateToken, async (req, res) => {
  const { messageText, toneProfile, intent, customPrompt, replyLength = 'medium', context = 'auto', voiceTraits, contactMemory } = req.body;
  const antiSlopOn = req.body.antiSlop !== false; // v2.3.0: on unless the sidebar pill turned it off
  const direction = intent === DIRECTION_INTENT ? cleanDirection(customPrompt) : '';

  if (!messageText || typeof messageText !== 'string' || messageText.trim().length < 5)
    return res.status(400).json({ error: 'Message text is required', code: 'NO_MESSAGE' });

  if (!intent || !INTENT_PROMPTS.hasOwnProperty(intent))
    return res.status(400).json({ error: 'Valid intent is required', code: 'NO_INTENT' });

  if (intent === DIRECTION_INTENT && !direction)
    return res.status(400).json({ error: 'Type a few words about what to say', code: 'NO_DIRECTION' });

  let user = req.user;
  user = await db.checkAndDowngradeTrial(user);
  const trialStatus = db.getTrialStatus(user);
  const plan = user.plan || 'free';
  const limits = PLAN_LIMITS[plan];

  // Check plan allows this intent. The 3-word bar works on every plan and
  // counts toward the plan's replies like any other draft.
  if (intent !== DIRECTION_INTENT && !limits.intents.includes(intent))
    return res.status(403).json({ error: `${INTENT_LABELS[intent]} is not available on your plan`, code: 'INTENT_LOCKED', upgrade: true });

  // Check usage limits
  if (plan === 'free' && (user.monthly_use_count || 0) >= limits.monthlyReplies) {
    return res.status(403).json({
      error: 'Free replies used up',
      code: 'FREE_LIMIT_REACHED',
      usesRemaining: 0,
      upgradeUrl: 'https://harelos.github.io/replymind'
    });
  }
  if ((plan === 'basic' || plan === 'pro') && user.monthly_use_count >= limits.monthlyReplies) {
    return res.status(403).json({
      error: 'Monthly limit reached. Upgrade for more replies.',
      code: 'MONTHLY_LIMIT_REACHED',
      usesRemaining: 0,
      upgradeUrl: 'https://harelos.github.io/replymind'
    });
  }

  // CHROME POLICY: never log messageText
  // CHROME POLICY: never log messageText, the direction or the contact note
  await db.logEvent(user.id, 'reply_generated', { intent, replyLength, plan, context, antiSlop: antiSlopOn, voiceRules: !!voiceTraits, memory: !!contactMemory });

  const detectedContext = context === 'auto' ? detectContext(messageText) : context;
  const systemPrompt = buildSystemPrompt({ toneProfile, intent, customPrompt, direction, replyLength, detectedContext, voiceTraits, contactMemory, antiSlopOn });
  const hasToneProfile = !!((toneProfile && toneProfile.trim()) || voiceRules(voiceTraits).text);
  const ownSignoff = voiceRules(voiceTraits).traits?.signoff || '';

  try {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      max_tokens: 600,
      temperature: 0.5,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Reply to this message:\n\n${messageText.trim().slice(0, 2000)}` }
      ]
    });

    let reply;
    try {
      const raw = completion.choices[0].message.content.trim();
      reply = JSON.parse(raw.replace(/```json|```/g, '').trim());
      if (typeof reply.text !== 'string') throw new Error('Invalid reply format');
    } catch (e) {
      return res.status(500).json({ error: 'Failed to parse AI response. Please try again.', code: 'PARSE_ERROR' });
    }

    // v2.3.0 Anti-AI Slop: the deterministic pass over what the model wrote.
    let slop = { on: antiSlopOn, fixed: 0, rules: [] };
    if (antiSlopOn) {
      const cleaned = antiSlop(reply.text, { signoff: ownSignoff });
      reply.text = cleaned.text;
      reply.wordCount = (cleaned.text.match(/\S+/g) || []).length;
      slop = { on: true, fixed: cleaned.changes.length, rules: [...new Set(cleaned.changes.map(c => c.rule))] };
    }

    // Track token usage for cost analytics
    const usage = completion.usage || {};
    await db.logEvent(user.id, 'token_usage', {
      prompt_tokens: usage.prompt_tokens || 0,
      completion_tokens: usage.completion_tokens || 0,
      total_tokens: usage.total_tokens || 0,
      model: 'gpt-4o-mini',
      intent, context: detectedContext
    });

    // Increment usage
    await db.incrementUseCount(user.id);

    // Update streak
    const streak = await db.updateStreak(user.id);

    const updatedUser = await db.getUserById(user.id);
    const usesRemaining = plan === 'free'
      ? Math.max(0, limits.monthlyReplies - (updatedUser?.monthly_use_count || 0))
      : (plan === 'basic' || plan === 'pro')
        ? Math.max(0, limits.monthlyReplies - (updatedUser?.monthly_use_count || 0))
        : null;

    const timeSaved = (updatedUser?.total_replies || 1) * MINUTES_SAVED_PER_REPLY; // estimate, see config/plans.js

    res.json({
      reply,
      detectedContext,
      contextLabel: contextLabel(detectedContext),
      usesRemaining,
      plan,
      hasToneProfile,
      streak: streak || 0,
      totalReplies: updatedUser?.total_replies || 0,
      timeSaved: Math.round(timeSaved),
      intentLabel: INTENT_LABELS[intent],
      antiSlop: slop,
      memoryUsed: !!cleanMemory(contactMemory),
      ...trialStatus,
      planLimits: limits
    });

  } catch (err) {
    if (err.name === 'AbortError' || err.message?.includes('timeout'))
      return res.status(504).json({ error: 'AI is taking too long. Please try again.', code: 'TIMEOUT' });
    console.error('Generate error:', err.message);
    report(err, 'generate');
    res.status(500).json({ error: 'Something went wrong on our end. Please try again.', code: 'SERVER_ERROR' });
  }
});

router.post('/batch', validateToken, async (req, res) => {
  const { rows, toneProfile, intent, customPrompt, replyLength = 'medium' } = req.body;

  if (!rows || !Array.isArray(rows) || rows.length === 0)
    return res.status(400).json({ error: 'Rows array is required', code: 'NO_ROWS' });

  if (rows.length > 20)
    return res.status(400).json({ error: 'Maximum batch size is 20 rows', code: 'BATCH_TOO_LARGE' });

  let user = req.user;
  user = await db.checkAndDowngradeTrial(user);
  const plan = user.plan || 'free';
  const limits = PLAN_LIMITS[plan];

  if (!limits.intents.includes(intent))
    return res.status(403).json({ error: `${INTENT_LABELS[intent]} is not available on your plan`, code: 'INTENT_LOCKED', upgrade: true });

  // Rough usage check
  if (plan === 'free' && (user.monthly_use_count || 0) + rows.length > limits.monthlyReplies) {
    return res.status(403).json({ error: 'Not enough free replies left for this batch.', code: 'FREE_LIMIT_REACHED', upgradeUrl: 'https://harelos.github.io/replymind' });
  }
  if ((plan === 'basic' || plan === 'pro') && user.monthly_use_count + rows.length > limits.monthlyReplies) {
    return res.status(403).json({ error: 'Not enough monthly limit left for this batch.', code: 'MONTHLY_LIMIT_REACHED', upgradeUrl: 'https://harelos.github.io/replymind' });
  }

  const lengthGuide = { short: '30-60 words', medium: '60-100 words', detailed: '100-150 words' }[replyLength] || '60-100 words';
  const hasToneProfile = toneProfile && toneProfile.trim().length > 0;
  const toneInstruction = hasToneProfile
    ? `The sender's personal communication style: "${toneProfile.trim()}". Match this tone very carefully.`
    : 'Use a professional, warm, and direct tone.';

  const intentInstruction = intent === 'custom' && customPrompt
    ? customPrompt.slice(0, 200)
    : INTENT_PROMPTS[intent];

  const systemPrompt = `You are an expert business communication assistant.
${toneInstruction}

INTENT: ${intentInstruction}

IMPORTANT RULES:
1. The reply should be ${lengthGuide}.
2. Write exactly ONE message tailored to the prospect.
3. Be persuasive, authentic, and highly customized to their context.
4. Do NOT include a subject line.

Return ONLY a raw JSON object — no markdown, no backticks, no explanation:
{"text":"...","wordCount":N}`;

  try {
    const results = await Promise.all(rows.map(async (row) => {
      const prompt = `Draft an email to ${row.name || 'this person'}. 
Context: ${row.context || 'general outreach'}. 
Original message/notes: ${row.notes || ''}`;

      try {
        const completion = await openai.chat.completions.create({
          model: 'gpt-4o-mini',
          max_tokens: 600,
          temperature: 0.7,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: prompt }
          ]
        });
        
        const raw = completion.choices[0].message.content.trim();
        const reply = JSON.parse(raw.replace(/```json|```/g, '').trim());
        if (req.body.antiSlop !== false && typeof reply.text === 'string') reply.text = antiSlop(reply.text).text;

        // Log individual token usage
        const usage = completion.usage || {};
        await db.logEvent(user.id, 'token_usage', {
          prompt_tokens: usage.prompt_tokens || 0,
          completion_tokens: usage.completion_tokens || 0,
          total_tokens: usage.total_tokens || 0,
          model: 'gpt-4o-mini',
          intent, context: 'batch_campaign'
        });

        await db.incrementUseCount(user.id);
        
        return {
          email: row.email,
          name: row.name,
          draft: reply.text,
          status: 'success'
        };
      } catch (err) {
        return { email: row.email, name: row.name, draft: null, status: 'error', error: err.message };
      }
    }));

    await db.updateStreak(user.id);
    await db.logEvent(user.id, 'batch_generated', { count: rows.length, intent, plan });

    res.json({ results });
  } catch (err) {
    console.error('Batch error:', err.message);
    report(err, 'generate_batch');
    res.status(500).json({ error: 'Failed to process batch campaign.', code: 'SERVER_ERROR' });
  }
});

module.exports = router;
module.exports.buildSystemPrompt = buildSystemPrompt;