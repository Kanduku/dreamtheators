const { randomBytes } = require('crypto');
const fs = require('fs');
const path = require('path');
const wa = require('./whatsapp');
const { saveMessage } = require('./messages');
const sessions = require('./sessions');
const config = require('../config');
const metrics = require('./metrics');
const C = require('../data/content');
const ai = require('./ai');
const { maskPhone } = require('../utils/format');

const MAX_NAME_LEN = 80;
const MAX_MESSAGE_LEN = 1000;
const MAX_CONTACT_LEN = 120;

// Per-sender rate limit (in-memory). Keeps the bot from spamming the Graph API.
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 12;
const RATE_MIN_INTERVAL_MS = 1200;
const rate = new Map();
let rateLimitEnabled = process.env.NODE_ENV !== 'test';

function rateLimit(phone) {
  if (!rateLimitEnabled) return 'ok';
  const now = Date.now();
  const entry = rate.get(phone) || { count: 0, reset: now + RATE_WINDOW_MS, last: 0 };
  if (now > entry.reset) {
    entry.count = 0;
    entry.reset = now + RATE_WINDOW_MS;
  }
  if (now - entry.last < RATE_MIN_INTERVAL_MS) {
    rate.set(phone, entry);
    return 'slow';
  }
  entry.count += 1;
  entry.last = now;
  if (rate.size > 2000) {
    for (const [k, v] of rate) if (now > v.reset) rate.delete(k);
  }
  rate.set(phone, entry);
  return entry.count > RATE_MAX ? 'limit' : 'ok';
}

function logEvent(event, fields = {}) {
  // Structured log without message content / PII beyond masked phone.
  const payload = { ts: new Date().toISOString(), event, ...fields };
  console.log('[bot] ' + JSON.stringify(payload));
}

function normalizePhone(value) {
  return String(value || '').replace(/\D/g, '');
}

function isOwner(from) {
  return Boolean(config.ownerPhone) && normalizePhone(from) === normalizePhone(config.ownerPhone);
}

function parseInput(msg) {
  if (msg.type === 'text') return { id: null, text: (msg.text?.body || '').trim() };
  if (msg.type === 'interactive') {
    const r = msg.interactive?.list_reply || msg.interactive?.button_reply || {};
    return { id: r.id || null, text: (r.title || '').trim() };
  }
  if (msg.type === 'button') return { id: msg.button?.payload || null, text: (msg.button?.text || '').trim() };
  return { id: null, text: '', unsupported: true, mediaType: msg.type || 'unknown' };
}

const MENU_IDS = new Set(['about', 'projects', 'contact', 'message', 'help', 'menu']);

function keywordIntent(t) {
  const s = String(t || '').toLowerCase().trim();
  if (!s) return null;
  if (/^(hi+|hello+|hey+|hai+|yo+|start|menu|namaste|hola|hii+|heyy+)\b/.test(s)) return 'menu';
  if (/^help$|\b(help|options|commands|what can you do|how does this work)\b/.test(s)) return 'help';
  if (/\b(about|who are you|who is this|intro|profile|owner|yourself|tell me about)\b/.test(s)) return 'about';
  if (/\b(project|projects|work|portfolio|github|built|build|made|apps?|websites?)\b/.test(s)) return 'projects';
  if (/\b(contact|email|phone|social|reach|linkedin|instagram|website|call|whatsapp number)\b/.test(s)) return 'contact';
  if (/\b(message|leave a message|leave msg|send message|note|talk to|reach out|ping|dm|connect me)\b/.test(s)) return 'message';
  if (/^(ok|okay|okk+|k|thanks|thank you|thx|ty|cool|great|nice|awesome|got it|sure|bye|goodbye|see you|gn|good night)\b/.test(s)) return 'smalltalk';
  return null;
}

function menuText() {
  return `${C.text.welcome}\n\n${C.LINE}\nReply with one of these:\n• *about* - about the owner\n• *projects* - work/projects\n• *contact* - contact & socials\n• *message* - leave a message\n• *help* - what I can do\n\nOr just type your question.`;
}

async function sendMenu(to) {
  const result = await wa.list(to, {
    header: `✨ ${C.PROFILE.botName} ✨`,
    body: C.text.welcome,
    footer: C.PROFILE.tagline,
    button: 'View Options',
    title: 'What would you like?',
    rows: C.menuRows,
  });
  if (!result.ok) {
    console.warn('[bot] list menu failed, falling back to text menu');
    await wa.text(to, menuText());
  }
  return result;
}

async function followUpButtons(to, body) {
  const result = await wa.buttons(to, body, [
    { id: 'message', title: 'Leave a message' },
    { id: 'menu', title: 'Menu' },
  ]);
  if (!result.ok) {
    console.warn('[bot] buttons failed, falling back to text');
    await wa.text(to, `${body}\n\n_Type *menu* for options, or *message* to leave a note._`);
  }
  return result;
}

async function safeMarkRead(messageId) {
  if (!messageId) return;
  try {
    await wa.markRead(messageId);
  } catch (err) {
    // non-fatal
    console.warn('[bot] markRead failed:', err.message);
  }
}

async function safeSend(to, body) {
  const result = await wa.text(to, body);
  if (!result.ok) console.warn('[bot] send failed', { to: maskPhone(to) });
  return result;
}

async function handleFreeform(to, text) {
  const reply = await ai.generateReply(text, to);
  if (reply) {
    await safeSend(to, reply);
    return 'ai_reply';
  }

  // No AI configured or AI failed: be helpful instead of dead-ending.
  await safeSend(
    to,
    `I got your message: "_${String(text || '').slice(0, 120)}_"\n\n` +
    "I can help with:\n" +
    "• *about* - about the owner\n" +
    "• *projects* - work/projects\n" +
    "• *contact* - contact & socials\n" +
    "• *message* - leave a note for the owner\n\n" +
    "Type *menu* to see options, or type *message* if you'd like me to pass your note along.",
  );
  return 'fallback_helpful';
}

function lastMessages(limit = 5) {
  const file = path.join(config.dataDir, 'messages.jsonl');
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function handleOwnerCommand(to, text) {
  const cmd = text.trim().split(/\s+/)[0].toLowerCase();
  if (cmd === '/stats') {
    const m = metrics.snapshot();
    return wa.text(to,
      `📊 *Bot stats*\n${C.LINE}\n` +
      `Messages in: ${m.messagesIn}\nHandled: ${m.messagesHandled}\nSaved messages: ${m.messages}\n` +
      `Flow completed: ${m.messageFlowCompleted}\nFlow abandoned: ${m.messageFlowAbandoned}\n` +
      `Rate limited: ${m.rateLimited}\nAPI failures: ${m.apiFailures}\nDelivery failures: ${m.deliveryFailures}`);
  }
  if (cmd === '/last') {
    const items = lastMessages(5);
    if (!items.length) return wa.text(to, 'No saved messages yet.');
    const body = items.map((m) => {
      const when = m.createdAt ? new Date(m.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '-';
      const contact = m.contact ? ` (${m.contact})` : '';
      const msg = String(m.message || '').slice(0, 120);
      return `• *${m.name || 'Unknown'}*${contact}\n  ${msg}\n  _${when}_  [${m.id || '-'}]`;
    }).join('\n\n');
    return wa.text(to, `🗂️ *Last messages*\n${C.LINE}\n${body}`);
  }
  if (cmd === '/help' || cmd === '/commands') {
    return wa.text(to,
      `🛠️ *Owner commands*\n${C.LINE}\n` +
      `• /stats - show counters\n• /last - show last 5 saved messages\n• /help - this message\n\n` +
      `Tip: send \`menu\` to see the public bot menu.`);
  }
  return null;
}

// ---------------- main entry ----------------
async function handleMessage(msg) {
  try {
    const to = msg.from;
    const input = parseInput(msg);
    const t = input.text.toLowerCase();
    const owner = isOwner(to);

    logEvent('message_in', { from: maskPhone(to), type: msg.type, hasId: Boolean(input.id), owner });

    const limited = rateLimit(to);
    if (limited !== 'ok') {
      metrics.inc('rateLimited');
      logEvent('rate_limited', { from: maskPhone(to), reason: limited });
      // Never silently drop. For rapid double-taps we still answer; for true bursts we warn.
      if (limited === 'limit') {
        await safeSend(to, "You're sending messages a bit quickly — I got you. Please wait a moment and try again.");
        return;
      }
      // 'slow' (rapid follow-up): continue handling so the user still gets a reply.
    }

    await safeMarkRead(msg.id);

    // Owner admin commands (work even during a flow).
    if (owner && t.startsWith('/')) {
      const handled = await handleOwnerCommand(to, t);
      if (handled) {
        metrics.inc('messagesHandled');
        logEvent('owner_command', { from: maskPhone(to), command: t.split(/\s+/)[0] });
        return;
      }
    }

    if (input.unsupported) {
      metrics.inc('messagesHandled');
      await safeSend(to, "I can read text messages best right now 🙏\nType *menu* to see options, *message* to leave a note, or send your question as text and I'll help.");
      if (config.ownerPhone && !owner) {
        await wa.text(config.ownerPhone,
          `🔔 *Non-text message received*\nFrom: +${to}\nType: ${input.mediaType}\nMessage ID: ${msg.id || '-'}\n\n(Ask them to send a text message, or follow up directly.)`);
      }
      logEvent('unsupported_message', { from: maskPhone(to), mediaType: input.mediaType });
      return;
    }

    // Global cancel.
    if (/^(cancel|stop|exit|reset)$/i.test(t) || input.id === 'cancel') {
      const session = await sessions.get(to);
      if (session) {
        await sessions.remove(to);
        metrics.inc('messageFlowAbandoned');
        await safeSend(to, '❌ Cancelled. No problem!');
        logEvent('flow_cancelled', { from: maskPhone(to), step: session.step });
      }
      metrics.inc('messagesHandled');
      return sendMenu(to);
    }

    let intent = MENU_IDS.has(input.id) ? input.id : null;
    const session = await sessions.get(to);

    // Inside a flow, free text answers the current question; only "menu"/a menu tap breaks out.
    if (!intent && (!session || t === 'menu')) intent = keywordIntent(t);

    if (intent && session) {
      await sessions.remove(to);
      metrics.inc('messageFlowAbandoned');
      logEvent('flow_abandoned', { from: maskPhone(to), step: session.step, reason: 'menu_intent' });
    }

    if (!intent && session) {
      await continueMessageFlow(to, session, input);
      metrics.inc('messagesHandled');
      return;
    }

    let outcome = intent || 'freeform';
    switch (intent) {
      case 'menu':
        await sendMenu(to);
        break;
      case 'about':
        await followUpButtons(to, C.text.about());
        break;
      case 'projects':
        await followUpButtons(to, C.text.projects());
        break;
      case 'contact':
        await followUpButtons(to, C.text.contact());
        break;
      case 'help':
        await followUpButtons(to, C.text.help());
        break;
      case 'message':
        await startMessageFlow(to);
        outcome = 'message_flow_start';
        break;
      case 'smalltalk':
        await safeSend(to, "Happy to help! 😊\n\nType *menu* to see options, *message* to leave a note for the owner, or just ask me anything.");
        outcome = 'smalltalk';
        break;
      default:
        outcome = await handleFreeform(to, input.text);
    }

    metrics.inc('messagesHandled');
    logEvent('handled', { from: maskPhone(to), intent: outcome });
  } catch (err) {
    console.error('[bot] handleMessage failed:', err);
    try {
      if (msg?.from) {
        await wa.text(msg.from, "Sorry, something went wrong on my side. Please try again, or type *menu* for options.");
      }
    } catch (_) {
      // last resort: nothing more we can do
    }
  }
}

// ---------------- leave-a-message flow ----------------
async function startMessageFlow(to) {
  await sessions.set(to, { step: 'name', data: {}, ts: Date.now() });
  await safeSend(to, "✉️ *Leave a message*\n_(Type *cancel* anytime to stop.)_\n\nFirst, what's your *name*?");
}

async function continueMessageFlow(to, s, input) {
  const text = input.text;
  const t = text.toLowerCase();
  const d = s.data;

  switch (s.step) {
    case 'name':
      if (text.length < 2) return safeSend(to, 'Please type your name 🙂');
      if (text.length > MAX_NAME_LEN) return safeSend(to, `Please keep the name under ${MAX_NAME_LEN} characters.`);
      d.name = text;
      s.step = 'contact';
      await sessions.set(to, s);
      return safeSend(to, `Nice to meet you, *${d.name}*! How can I reach you back? (email or phone)\n\n_Type *skip* if you prefer not to share._`);

    case 'contact': {
      if (t !== 'skip' && text.length > MAX_CONTACT_LEN) {
        return safeSend(to, `Please keep contact details under ${MAX_CONTACT_LEN} characters, or type *skip*.`);
      }
      d.contact = (t === 'skip' || !text) ? '' : text;
      s.step = 'message';
      await sessions.set(to, s);
      return safeSend(to, 'Got it. What message would you like to leave?');
    }

    case 'message':
      if (text.length < 2) return safeSend(to, 'Please type a short message so I can pass it along.');
      if (text.length > MAX_MESSAGE_LEN) return safeSend(to, `Please keep your message under ${MAX_MESSAGE_LEN} characters (it’s currently ${text.length}).`);
      d.message = text;
      s.step = 'confirm';
      await sessions.set(to, s);
      return followUpButtonsOrConfirm(to, summary(d) + '\n\nShall I send this?');

    case 'confirm':
      if (input.id === 'confirm' || /^(yes|y|confirm|ok|okay|send)$/i.test(text)) return finalise(to, s);
      return followUpButtonsOrConfirm(to, 'Please tap *Send message* to submit, or *Cancel* to stop.');

    default:
      await sessions.remove(to);
      metrics.inc('messageFlowAbandoned');
      return safeSend(to, "Let's start over. Type *menu* to see options.");
  }
}

async function followUpButtonsOrConfirm(to, body) {
  const result = await wa.buttons(to, body, [
    { id: 'confirm', title: 'Send message' },
    { id: 'cancel', title: 'Cancel' },
  ]);
  if (!result.ok) {
    await safeSend(to, `${body}\n\nReply with *yes* to send, or *cancel* to stop.`);
  }
  return result;
}

function summary(d) {
  const contactLine = d.contact ? `\n📇 Contact: ${d.contact}` : '';
  return `📋 *MESSAGE PREVIEW*\n${C.LINE}\n👤 ${d.name}${contactLine}\n💬 ${d.message}\n${C.LINE}`;
}

async function finalise(to, s) {
  await sessions.remove(to);
  const d = s.data;
  const id = `MSG-${randomBytes(4).toString('hex').toUpperCase()}`;

  const saved = await saveMessage({
    id,
    phone: to,
    name: d.name,
    contact: d.contact || '',
    message: d.message,
    createdAt: new Date().toISOString(),
  });

  const warn = saved ? '' : '\n\n_(Note: there was a small issue saving this on my side, but I may have still notified the owner.)_';
  await safeSend(to,
    `✅ *Message received!*\n🔖 Reference: *${id}*\n\n${summary(d)}\n\nThanks for reaching out — I'll get back to you soon.${warn}\n\n${C.text.footer}`);

  if (config.ownerPhone && !isOwner(to)) {
    await wa.text(config.ownerPhone, `🔔 *New message ${id}*\n📱 +${to}\n\n${summary(d)}`);
  }

  metrics.inc('messageFlowCompleted');
  logEvent('message_saved', { from: maskPhone(to), id, saved: Boolean(saved) });
}

function setRateLimitEnabled(v) { rateLimitEnabled = Boolean(v); rate.clear(); }
function clearRateLimits() { rate.clear(); }

module.exports = { handleMessage, parseInput, keywordIntent, _test: { rateLimit, summary, lastMessages, setRateLimitEnabled, clearRateLimits } };
