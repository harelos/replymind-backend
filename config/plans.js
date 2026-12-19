// config/plans.js — the one definition of what each plan gets (v2.2.0).
// routes/auth.js and routes/generate.js both read this, so the limits the
// extension shows and the limits the server enforces cannot drift apart.
const ALL_INTENTS = ['accept','decline','maybe','schedule','delegate','ask_info','check_in','negotiate','thank_you','apologize','introduce','custom'];
const FREE_INTENTS = ['accept','decline','maybe','schedule','ask_info'];
// v2.3.0: the 3-word bar ("push to Thu, keep price firm" + Enter). Works on every
// plan, Free included, and counts toward the plan's monthly replies. Not one of
// the 5/12 intent chips, so it is not in the lists above.
const DIRECTION_INTENT = 'direction';

// Free: 15 replies a month, 5 intents, 3 remembered contacts (contact memory
// lives in the extension; the number here is what /me reports).
// Pro is sold as unlimited replies and unlimited memory: $9/mo or $69/yr.
const PLAN_LIMITS = {
  free:     { monthlyReplies: 15,       intents: FREE_INTENTS,                             contacts: 3,        reminders: 1 },
  basic:    { monthlyReplies: 50,       intents: ALL_INTENTS.filter(i => i !== 'custom'),  contacts: 20,       reminders: 5 },
  pro:      { monthlyReplies: Infinity, intents: ALL_INTENTS,                              contacts: Infinity, reminders: Infinity },
  business: { monthlyReplies: Infinity, intents: ALL_INTENTS,                              contacts: Infinity, reminders: Infinity },
  premium:  { monthlyReplies: Infinity, intents: ALL_INTENTS,                              contacts: Infinity, reminders: Infinity }
};

const PRO_PRICING = { currency: 'USD', monthly: 9, annual: 69, annualPerMonth: 5.75, annualSavePct: 36 };

// Average minutes a drafted reply saves. Used for timeSaved; an estimate, and
// the extension labels it as one.
const MINUTES_SAVED_PER_REPLY = 3.5;

module.exports = { ALL_INTENTS, FREE_INTENTS, DIRECTION_INTENT, PLAN_LIMITS, PRO_PRICING, MINUTES_SAVED_PER_REPLY };
