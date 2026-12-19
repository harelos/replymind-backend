// lib/antiSlopFilter.js — the deterministic "Anti-AI Slop" pass (v2.3.0).
//
// Runs on every generated draft when antiSlop is on (the default). No model
// call, no randomness: the same input always gives the same output, so a test
// can pin every rule. It removes the tells that make a recipient think "AI":
//   - em-dashes (and " -- " / spaced en-dashes used as dashes)
//   - stock filler sentences ("I hope this email finds you well")
//   - a gushing first sentence ("Thank you so much for reaching out with this
//     thoughtful inquiry!")
//   - the cliché words and phrases in PHRASES below
// The greeting line, the person's name and the user's own sign-off are left as
// they are. "Warm regards" stays when it IS the user's measured sign-off.
//
// The same file runs in the browser (replymind.xyz live demo): it attaches to
// window.ReplyMindAntiSlop when there is no CommonJS module. Copy it to the site
// unchanged (site/assets/anti-slop.js); test/anti-slop.test.js checks the copy
// when SITE_DIR is set.
(function (root) {
  'use strict';

  // Whole sentences that carry nothing. Removed wherever they appear.
  const FILLER_SENTENCES = [
    /^i hope (this|my) (e-?mail|message|note) finds you (well|in good health|in good spirits)\b/i,
    /^i hope you('re| are) (doing )?(well|great|good)\b/i,
    /^i hope you('re| are) having an? (great|good|wonderful|fantastic|lovely) (day|week|weekend)\b/i,
    /^i hope all is well\b/i,
    /^i trust this (e-?mail|message) finds you well\b/i,
  ];

  // A first sentence that only flatters or gushes. Removed when it is the
  // opener and something else follows. A plain "Thanks for the update." stays.
  const GUSHING_OPENERS = [
    /^(thank you|thanks|many thanks)\b[^.!?]*\b(so much|very much|really|truly|thoughtful|kind|wonderful|fantastic|detailed|great)\b/i,
    /^(thank you|thanks)( so much)? for (reaching out|getting in touch|contacting (me|us)|your (e-?mail|message|note|inquiry|enquiry))[^.!?]*!/i,
    /^(what a )?(great|excellent|fantastic|wonderful|good) question\b/i,
    /^i('m| am) (so |really |truly )?(glad|happy|delighted|thrilled) (you reached out|you got in touch|to hear from you)\b/i,
    /^i (really |truly |greatly )?appreciate (you|your) (reaching out|getting in touch|taking the time|thoughtful)\b/i,
  ];

  // [pattern, replacement, rule name]. Replacement keeps the case of the first letter.
  const PHRASES = [
    [/\b(please )?(don't|do not) hesitate to\b/gi, 'feel free to', 'dont_hesitate'],
    [/\bjust (wanted to )?circl(e|ing) back\b/gi, 'following up', 'circling_back'],
    [/\bcircling back\b/gi, 'following up', 'circling_back'],
    [/\bcircle back\b/gi, 'follow up', 'circling_back'],
    [/\bdelve into\b/gi, 'look into', 'delve'],
    [/\bdelving into\b/gi, 'looking into', 'delve'],
    [/\bdelves into\b/gi, 'looks into', 'delve'],
    [/\bdelve\b/gi, 'dig', 'delve'],
    [/\bdelving\b/gi, 'digging', 'delve'],
    [/\b(so |really |very )?thrilled to\b/gi, 'glad to', 'thrilled'],
    [/\b(so |really |very )?excited to share\b/gi, 'glad to share', 'excited_to_share'],
    [/\ba rich tapestry of\b/gi, 'a mix of', 'tapestry'],
    [/\brich tapestry\b/gi, 'mix', 'tapestry'],
    [/\btapestry of\b/gi, 'mix of', 'tapestry'],
    [/\btapestry\b/gi, 'mix', 'tapestry'],
    // leverage as a verb only (followed by a determiner or pronoun); the noun stays.
    [/\bleverag(e|es|ed|ing) (?=(our|your|the|this|that|these|those|its|their|my|his|her|a|an|it|them|existing|every|all)\b)/gi,
      (m, g) => ({ e: 'use ', es: 'uses ', ed: 'used ', ing: 'using ' })[g.toLowerCase()], 'leverage'],
    [/ seamlessly\b/gi, '', 'seamlessly'],
    [/\bseamlessly /gi, '', 'seamlessly'],
    [/\bseamless\b/gi, 'smooth', 'seamless'],
  ];

  const DASH = /\s*(?:—|\s--\s|\s–\s)\s*/g;          // em-dash, " -- ", spaced en-dash
  const CLAUSE_START = /^(i|we|you|it|that|this|they|he|she|there)\b/i; // a new clause gets a period; "and", "but", "which" a comma

  function matchCase(src, rep) {
    if (!rep || !src) return rep;
    return src[0] === src[0].toUpperCase() && src[0] !== src[0].toLowerCase()
      ? rep[0].toUpperCase() + rep.slice(1) : rep;
  }
  const cap = (s) => s.replace(/^(\s*)([a-z])/, (m, sp, c) => sp + c.toUpperCase());
  const words = (s) => (String(s).match(/[A-Za-z0-9'’]+/g) || []).length;

  function splitSentences(line) {
    return line.match(/[^.!?]+(?:[.!?]+["')\]]*|$)\s*/g) || [line];
  }

  // One sentence: em-dashes to commas, periods or parentheses.
  function fixDashes(sentence, changes) {
    const parts = sentence.split(DASH);
    if (parts.length === 1) return sentence;
    let out;
    if (parts.length === 3 && words(parts[1]) <= 8) {
      // "We moved the call — it was too early — to Friday." -> parentheses
      out = `${parts[0]} (${parts[1].trim()}) ${parts[2]}`;
    } else {
      out = parts[0];
      for (let i = 1; i < parts.length; i++) {
        const next = parts[i];
        if (!next.trim()) continue;
        if (CLAUSE_START.test(next) && words(next) >= 3 && words(out) >= 2) {
          out = out.replace(/[,;:\s]+$/, '') + '. ' + cap(next);
        } else {
          out = out.replace(/[,;:\s]+$/, '') + ', ' + next;
        }
      }
    }
    changes.push({ rule: 'em_dash', from: sentence.trim(), to: out.trim() });
    return out;
  }

  function isGreeting(line) {
    return /^(hi|hey|hello|dear|good (morning|afternoon|evening)|morning)\b[^.!?]{0,40}[,!]?$/i.test(line.trim());
  }

  function antiSlop(input, opts) {
    const o = opts || {};
    const ownSignoff = String(o.signoff || '').trim().toLowerCase().replace(/[,.!]+$/, '');
    const changes = [];
    if (typeof input !== 'string' || !input.trim()) return { text: input, changes };

    const lines = input.replace(/\r\n?/g, '\n').split('\n');
    let openerChecked = false;
    const out = [];

    for (let li = 0; li < lines.length; li++) {
      let line = lines[li];
      if (!line.trim()) { out.push(''); continue; }
      if (isGreeting(line)) { out.push(line); continue; }

      // A sign-off line on its own: "Warm regards," stays only if it is theirs.
      const bare = line.trim().toLowerCase().replace(/[,.!]+$/, '');
      if (bare === 'warm regards' || bare === 'warmest regards') {
        if (ownSignoff === bare) { out.push(line); continue; }
        const rep = o.signoff ? String(o.signoff).trim().replace(/[,.!]+$/, '') : 'Best';
        changes.push({ rule: 'warm_regards', from: line.trim(), to: rep + ',' });
        out.push(rep + ',');
        continue;
      }

      // A greeting with text after it on the same line: keep the greeting part.
      let lead = '';
      const g = line.match(/^((?:hi|hey|hello|dear)\b[^,!]{0,40}[,!]\s+)(.+)$/i);
      if (g) { lead = g[1]; line = g[2]; }

      const kept = [];
      const sentences = splitSentences(line);
      for (let si = 0; si < sentences.length; si++) {
        let s = sentences[si];
        const t = s.trim();
        if (!t) continue;
        if (FILLER_SENTENCES.some((re) => re.test(t))) {
          changes.push({ rule: 'filler_sentence', from: t, to: '' });
          continue;
        }
        if (!openerChecked) {
          openerChecked = true;
          const restOfReply = sentences.slice(si + 1).join(' ') + lines.slice(li + 1).join(' ');
          if (GUSHING_OPENERS.some((re) => re.test(t)) && words(restOfReply) >= 2) {
            changes.push({ rule: 'gushing_opener', from: t, to: '' });
            continue;
          }
        }
        for (const [re, rep, rule] of PHRASES) {
          s = s.replace(re, (...m) => {
            const r = typeof rep === 'function' ? rep(...m) : rep;
            const fixed = r ? matchCase(m[0].trim(), r) + (/\s$/.test(m[0]) && !/\s$/.test(r) ? ' ' : '') : '';
            changes.push({ rule, from: m[0].trim(), to: fixed.trim() });
            return fixed;
          });
        }
        s = fixDashes(s, changes);
        kept.push(s);
      }
      let rebuilt = kept.join('').replace(/\s+$/, '');
      if (!rebuilt.trim()) {
        if (lead) out.push(lead.trimEnd());
        continue;
      }
      rebuilt = lead ? lead + rebuilt.trimStart() : cap(rebuilt);
      out.push(rebuilt);
    }

    let text = out.join('\n')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/ +([,.;:!?])/g, '$1')
      .replace(/,\s*([.!?])/g, '$1')
      .replace(/([.!?])\s*,/g, '$1')
      .replace(/\( +/g, '(').replace(/ +\)/g, ')')
      .replace(/([.!?]) +([a-z])/g, (m, p, c) => p + ' ' + c.toUpperCase())
      .replace(/\n{3,}/g, '\n\n')
      .replace(/^\n+|\s+$/g, '');
    return { text, changes };
  }

  const api = { antiSlop, RULES: ['em_dash', 'filler_sentence', 'gushing_opener', 'warm_regards'].concat([...new Set(PHRASES.map((p) => p[2]))]) };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ReplyMindAntiSlop = api;
})(typeof window !== 'undefined' ? window : globalThis);
