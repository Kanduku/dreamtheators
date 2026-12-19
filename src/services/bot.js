const { randomBytes } = require('crypto');
const wa = require('./whatsapp');
const { saveMessage } = require('./messages');
const sessions = require('./sessions');
const config = require('../config');
const C = require('../data/content');
const { maskPhone } = require('../utils/format');

const getSession = (phone) => sessions.get(phone);

function parseInput(msg) {
  if (msg.type === 'text') return { id: null, text: (msg.text?.body || '').trim() };
  if (msg.type === 'interactive') {
    const r = msg.interactive?.list_reply || msg.interactive?.button_reply || {};
    return { id: r.id || null, text: r.title || '' };
  }
  if (msg.type === 'button') return { id: msg.button?.payload || null, text: msg.button?.text || '' };
  return { id: null, text: '', unsupported: true };
}

const MENU_IDS = ['about', 'projects', 'contact', 'message', 'help', 'menu'];

function keywordIntent(t) {
  if (/^(hi+|hello+|hey+|hai|start|menu|help|namaste|hola)\b/.test(t)) return 'menu';
  if (/^help$|\b(help|options|commands)\b/.test(t)) return 'help';
  if (/about|who are you|intro|profile|owner/.test(t)) return 'about';
  if (/project|work|portfolio|github|built|build/.test(t)) return 'projects';
  if (/contact|email|phone|social|reach|linkedin|instagram|website/.test(t)) return 'contact';
  if (/message|leave|note|talk|reach out|ping/.test(t)) return 'message';
  return null;
}

const sendMenu = (to) => wa.list(to, {
  header: `✨ ${C.PROFILE.botName} ✨`,
  body: C.text.welcome,
  footer: C.PROFILE.tagline,
  button: 'View Options',
  title: 'What would you like?',
  rows: C.menuRows,
});

// ---------------- main entry ----------------
async function handleMessage(msg) {
  const to = msg.from;
  const input = parseInput(msg);
  const t = input.text.toLowerCase();
  console.log(`[bot] ${maskPhone(to)} (${msg.type}): ${input.id || input.text || '-'}`);
  wa.markRead(msg.id);

  if (input.unsupported) return wa.text(to, 'I can only read text messages for now 🙏\n\n' + C.text.fallback);

  if (/^(cancel|stop|exit|reset)$/.test(t) || input.id === 'cancel') {
    if (await sessions.remove(to)) await wa.text(to, '❌ Cancelled. No problem!');
    return sendMenu(to);
  }

  let intent = MENU_IDS.includes(input.id) ? input.id : null;
  const session = await getSession(to);
  // Inside a flow, free text answers the current question; only "menu"/a menu tap breaks out.
  if (!intent && (!session || t === 'menu')) intent = keywordIntent(t);
  if (intent && session) await sessions.remove(to);

  if (!intent && session) return continueMessageFlow(to, session, input);

  switch (intent) {
    case 'menu': return sendMenu(to);
    case 'about': return wa.text(to, C.text.about());
    case 'projects': return wa.text(to, C.text.projects());
    case 'contact': return wa.text(to, C.text.contact());
    case 'help': return wa.text(to, C.text.help());
    case 'message': return startMessageFlow(to);
    default: return wa.text(to, C.text.fallback);
  }
}

// ---------------- leave-a-message flow ----------------
async function startMessageFlow(to) {
  await sessions.set(to, { step: 'name', data: {}, ts: Date.now() });
  await wa.text(to, "✉️ *Leave a message*\n_(Type *cancel* anytime to stop.)_\n\nFirst, what's your *name*?");
}

async function continueMessageFlow(to, s, input) {
  const text = input.text;
  const d = s.data;

  switch (s.step) {
    case 'name':
      if (text.length < 2) return wa.text(to, 'Please type your name 🙂');
      d.name = text;
      s.step = 'message';
      await sessions.set(to, s);
      return wa.text(to, `Nice to meet you, *${d.name}*! What message would you like to leave?`);

    case 'message':
      if (text.length < 2) return wa.text(to, 'Please type a short message so I can pass it along.');
      d.message = text;
      s.step = 'confirm';
      await sessions.set(to, s);
      return wa.buttons(to, summary(d) + '\n\nShall I send this?', [
        { id: 'confirm', title: 'Send message' },
        { id: 'cancel', title: 'Cancel' },
      ]);

    case 'confirm':
      if (input.id === 'confirm' || /^(yes|y|confirm|ok|okay|send)$/i.test(text)) return finalise(to, s);
      return wa.buttons(to, 'Please tap *Send message* to submit, or *Cancel* to stop.', [
        { id: 'confirm', title: 'Send message' },
        { id: 'cancel', title: 'Cancel' },
      ]);

    default:
      await sessions.remove(to);
      return wa.text(to, C.text.fallback);
  }
}

function summary(d) {
  return `📋 *MESSAGE PREVIEW*\n${C.LINE}\n👤 ${d.name}\n💬 ${d.message}\n${C.LINE}`;
}

async function finalise(to, s) {
  await sessions.remove(to);
  const d = s.data;
  const id = `MSG-${randomBytes(4).toString('hex').toUpperCase()}`;

  await saveMessage({
    id,
    phone: to,
    name: d.name,
    message: d.message,
    createdAt: new Date().toISOString(),
  });

  await wa.text(to,
    `✅ *Message received!*\n🔖 Reference: *${id}*\n\n${summary(d)}\n\nThanks for reaching out — I'll get back to you soon.\n\n${C.text.footer}`);

  if (config.ownerPhone && config.ownerPhone !== to) {
    await wa.text(config.ownerPhone, `🔔 *New message ${id}*\n📱 +${to}\n\n${summary(d)}`);
  }
}

module.exports = { handleMessage, parseInput, keywordIntent };
