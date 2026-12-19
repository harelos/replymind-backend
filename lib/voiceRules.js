// lib/voiceRules.js — turns the extension's measured voice (onboarding/voice.js
// traits: avgSentence, greeting, signoff, usesContractions, formality,
// exclamPer100) into hard rules for the system prompt (v2.3.0).
//
// The traits come from the browser, so every field is checked and bounded here:
// numbers are clamped, strings are short words only. Anything else is ignored.

const WORD = /^[A-Za-z][A-Za-z .'’-]{0,23}$/;

function cleanTraits(t) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
  const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : null);
  const str = (v) => (typeof v === 'string' && WORD.test(v.trim()) ? v.trim().replace(/[,.!]+$/, '') : null);
  const out = {
    avgSentence: num(t.avgSentence, 4, 40),
    greeting: str(t.greeting),
    signoff: str(t.signoff),
    usesContractions: typeof t.usesContractions === 'boolean' ? t.usesContractions : null,
    formality: num(t.formality, 0, 100),
    exclamPer100: typeof t.exclamPer100 === 'number' && Number.isFinite(t.exclamPer100) ? Math.max(0, Math.min(20, t.exclamPer100)) : null,
  };
  return Object.values(out).some((v) => v !== null) ? out : null;
}

function voiceRules(traits) {
  const v = cleanTraits(traits);
  if (!v) return { traits: null, text: '' };
  const r = [];
  if (v.avgSentence) r.push(`Their sentences average ${v.avgSentence} words. Keep every sentence under ${v.avgSentence + 6} words.`);
  if (v.greeting) r.push(`Open with "${v.greeting}" and the recipient's first name, then a comma, on its own line.`);
  else if (v.greeting === null && 'greeting' in (traits || {})) r.push('Open with the recipient\'s first name and a comma, or no greeting at all. Never "Dear".');
  if (v.signoff) r.push(`End with "${v.signoff}," on its own line and nothing after it: no name, no placeholder.`);
  else if (v.signoff === null && 'signoff' in (traits || {})) r.push('No sign-off phrase. End on the last sentence.');
  if (v.usesContractions === true) r.push('Use contractions (I\'ll, don\'t, it\'s).');
  if (v.usesContractions === false) r.push('Write words out in full (I will, do not). No contractions.');
  if (v.formality !== null) {
    if (v.formality <= 35) r.push('Casual and direct, like writing to a colleague they like.');
    else if (v.formality >= 65) r.push('Formal and measured, never stiff.');
    else r.push('Professional and plain. Not stiff, not chatty.');
  }
  if (v.exclamPer100 !== null && v.exclamPer100 < 0.4) r.push('No exclamation marks.');
  return { traits: v, text: r.map((x, i) => `${i + 1}. ${x}`).join('\n') };
}

// The words and habits recipients recognise as generated text. The filter in
// lib/antiSlopFilter.js removes what still gets through.
const ANTI_SLOP_PROMPT = [
  'Never use an em-dash (—). Use a comma, a period or parentheses.',
  'Never write: "I hope this email finds you well", "I hope you are doing well", "delve", "thrilled to", "excited to share", "tapestry", "please don\'t hesitate to", "circling back", "leverage", "seamless(ly)", "Warm regards" (unless it is their sign-off above).',
  'Do not open by thanking them for a thoughtful message or praising the question. Start with the answer.',
  'No filler, no summary of their email back to them, no offer of further help at the end.',
].join('\n');

function lengthGuide(replyLength) {
  return {
    short: '1 or 2 sentences',
    medium: '2 to 4 sentences. Longer only if the message asks several questions',
    detailed: 'as long as the message needs, at most 150 words',
  }[replyLength] || '2 to 4 sentences. Longer only if the message asks several questions';
}

// The 3-word bar: what the person typed, trimmed and bounded.
function cleanDirection(s) {
  if (typeof s !== 'string') return '';
  const t = s.replace(/\s+/g, ' ').trim().slice(0, 120);
  return /[A-Za-z0-9֐-׿À-ɏ]/.test(t) ? t : '';
}

// A contact note the person saved for this recipient (extension: chrome.storage.local).
function cleanMemory(m) {
  if (!m || typeof m !== 'object') return null;
  const note = typeof m.note === 'string' ? m.note.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  if (!note) return null;
  const name = typeof m.name === 'string' ? m.name.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  return { name, note };
}

module.exports = { cleanTraits, voiceRules, ANTI_SLOP_PROMPT, lengthGuide, cleanDirection, cleanMemory };
