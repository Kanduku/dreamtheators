const { randomBytes } = require('crypto');
const wa = require('./whatsapp');
const messages = require('./messages');
const sessions = require('./sessions');
const config = require('../config');
const metrics = require('./metrics');
const C = require('../data/content');
const ai = require('./ai');
const followup = require('./followup');
const memory = require('./memory');
const { maskPhone } = require('../utils/format');
const { logger } = require('../utils/logger');

const { createLimiter, limitByKey } = require('../utils/limit');
const aiLimit = createLimiter(config.aiConcurrency);
const waLimit = createLimiter(config.waSendConcurrency);

async function generateReplyLimited(text, from, opts) { return aiLimit(() => ai.generateReply(text, from, opts)); }
async function safeSendLimited(to, body) { return waLimit(() => safeSend(to, body)); }

const MAX_NAME_LEN = 80;
const MAX_MESSAGE_LEN = 1000;
const MAX_CONTACT_LEN = 120;

// Per-sender rate limit. Uses Redis when available so multiple instances share limits.
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 12;
const RATE_MIN_INTERVAL_MS = 1200;
const rate = new Map();
let rateLimitEnabled = process.env.NODE_ENV !== 'test';

async function rateLimit(phone) {
  if (!rateLimitEnabled) return 'ok';
  const key = String(phone || 'unknown');
  // Shared limiter across instances
  if (config.redisUrl) {
    try {
      const redis = require('./redis');
      const c = await redis.getClient();
      if (c) {
        const minKey = `rl:min:${key}`;
        const min = await c.set(minKey, '1', 'PX', RATE_MIN_INTERVAL_MS, 'NX');
        if (min !== 'OK') return 'slow';
        const n = await c.incr(`rl:win:${key}`);
        if (n === 1) await c.pexpire(`rl:win:${key}`, RATE_WINDOW_MS);
        return n > RATE_MAX ? 'limit' : 'ok';
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'rate.redis_fallback');
    }
  }
  // In-memory fallback (single instance)
  const now = Date.now();
  const entry = rate.get(key) || { count: 0, reset: now + RATE_WINDOW_MS, last: 0 };
  if (now > entry.reset) { entry.count = 0; entry.reset = now + RATE_WINDOW_MS; }
  if (now - entry.last < RATE_MIN_INTERVAL_MS) { rate.set(key, entry); return 'slow'; }
  entry.count += 1; entry.last = now;
  if (rate.size > 2000) { for (const [k, v] of rate) if (now > v.reset) rate.delete(k); }
  rate.set(key, entry);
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
  if (msg.type === 'text') return { id: null, text: (msg.text?.body || '').trim(), type: 'text' };
  if (msg.type === 'interactive') {
    const r = msg.interactive?.list_reply || msg.interactive?.button_reply || {};
    return { id: r.id || null, text: (r.title || '').trim(), type: 'interactive' };
  }
  if (msg.type === 'button') return { id: msg.button?.payload || null, text: (msg.button?.text || '').trim(), type: 'button' };
  if (msg.type === 'audio' || msg.type === 'voice') {
    const a = msg.audio || msg.voice || {};
    return { id: null, text: '', type: 'audio', mediaId: a.id, mimeType: a.mime_type || 'audio/ogg' };
  }
  if (msg.type === 'image') return { id: null, text: (msg.image?.caption || '').trim(), type: 'image' };
  if (msg.type === 'video') return { id: null, text: (msg.video?.caption || '').trim(), type: 'video' };
  if (msg.type === 'document') return { id: null, text: (msg.document?.caption || '').trim(), type: 'document' };
  return { id: null, text: '', unsupported: true, mediaType: msg.type || 'unknown' };
}

const MENU_IDS = new Set(['about', 'projects', 'contact', 'message', 'help', 'menu']);

function keywordIntent(t) {
  const s = String(t || '').toLowerCase().trim();
  if (!s) return null;
  // Only real actions stay deterministic. Greetings/small talk/about/etc. are
  // handled conversationally by Gemini so the chat feels human.
  if (/^menu\b/.test(s)) return 'menu';
  if (/\b(help|options|commands|what can you do|how does this work)\b/.test(s)) return 'help';
  if (/\b(about|who are you|who is this|intro|profile|yourself|tell me about)\b/.test(s)) return 'about';
  if (/\b(project|projects|work|portfolio|github|built|build|made|apps?|websites?)\b/.test(s)) return 'projects';
  if (/\b(contact|email|phone|social|linkedin|instagram|website|whatsapp number)\b/.test(s)) return 'contact';
  if (/\b(message|leave a message|leave msg|send message|leave a note|talk to|reach out|ping|dm)\b/.test(s)) return 'message';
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

async function safeMarkRead(messageId) {
  if (!messageId) return;
  try {
    const result = await wa.markRead(messageId);
    if (!result?.ok) {
      logger.warn({ status: result?.status, error: result?.error }, 'whatsapp.mark_read_failed');
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'whatsapp.mark_read_failed');
  }
}

async function safeSend(to, body) {
  const result = await wa.text(to, body);
  if (!result.ok) console.warn('[bot] send failed', { to: maskPhone(to) });
  return result;
}

const QUICK_KEYS = ['details', 'contact', 'note'];

function quickRepliesFor(text) {
  const s = String(text || '').toLowerCase();
  if (!s) return [];
  if (/\b(price|cost|quote|project|build|make|website|app|hire|work|collab|service)\b/.test(s)) {
    return [
      { id: 'about', title: 'Tell me more' },
      { id: 'contact', title: 'Share contact' },
      { id: 'message', title: 'Leave a note' },
    ];
  }
  if (/\b(call|reach|contact|email|phone|whatsapp|instagram|linkedin|github)\b/.test(s)) {
    return [
      { id: 'contact', title: 'Share contact' },
      { id: 'message', title: 'Leave a note' },
    ];
  }
  return [];
}

function parseTime(t) {
  const m = String(t || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return { h: Number(m[1]), m: Number(m[2]) };
}

function isWithinBusinessHours(date = new Date()) {
  const days = new Set(String(config.businessDays || '0-6').split(',').flatMap((part) => {
    const p = part.trim();
    const m = p.match(/^(\d)-(\d)$/);
    if (m) return Array.from({ length: Number(m[2]) - Number(m[1]) + 1 }, (_, i) => Number(m[1]) + i);
    return p ? [Number(p)] : [];
  }));
  const start = parseTime(config.businessStart);
  const end = parseTime(config.businessEnd);
  if (!start || !end) return true;
  let day = 0;
  let minutes = 0;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: config.businessTz, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(date);
    const get = (type) => parts.find((p) => p.type === type)?.value;
    const dow = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[get('weekday')] ?? 0;
    day = dow;
    minutes = Number(get('hour')) * 60 + Number(get('minute'));
  } catch {
    return true;
  }
  if (!days.has(day)) return false;
  const startMin = start.h * 60 + start.m;
  const endMin = end.h * 60 + end.m;
  return minutes >= startMin && minutes < endMin;
}

function detectSentiment(text) {
  const s = String(text || '').toLowerCase();
  if (!s) return 'neutral';
  if (/\b(angry|upset|frustrated|bad|terrible|worst|useless|stupid|hate|scam|fraud|cheat|not working|broken|rude|wtf)\b/.test(s)) return 'negative';
  return 'neutral';
}

function isUrgent(text) {
  return /\b(urgent|asap|emergency|call me|call now|speak to (a )?human|real person|manager|escalate|immediately|help me now)\b/i.test(String(text || ''));
}

function isGroupMessage(msg) {
  const jid = String(msg?.context?.from || msg?.from || '');
  return /@g\.us$/.test(jid) || msg?.chat_type === 'group';
}

function isMentioned(msg) {
  const t = String(msg?.text?.body || '').toLowerCase();
  const name = String(C.PROFILE.ownerName || '').toLowerCase().trim().split(/\s+/)[0];
  if (name && !/your/.test(name) && t.includes(name)) return true;
  return false;
}

async function handleUrgentHandoff(to, text) {
  metrics.inc('handoffs');
  await safeSend(to, "I hear you. I’ll get this in front of the owner now. Can you share your name and best way to reach you?\n\nOr just type *message* to leave the details.");
  if (config.ownerPhone && !isOwner(to)) {
    await wa.text(config.ownerPhone,
      `🔴 *Urgent / human request*\nFrom: +${to}\nMessage: ${String(text || '').slice(0, 400)}\n\nReply to them directly on WhatsApp.`);
  }
  return 'urgent_handoff';
}

function profileValue(value) {
  const text = String(value || '').trim();
  return text && !/(your name|your@email|your-website|yourname|example\.com|x{3,}|project one|project two|short description)/i.test(text)
    ? text
    : '';
}

function ownerLabel() {
  return profileValue(C.PROFILE.ownerName) || 'the owner';
}

function faqDirectReply(text) {
  const t = String(text || '').toLowerCase().trim();
  if (!t) return null;
  if (/^(hi|hello|hey|good morning|good afternoon|good evening)( there)?[!. ]*$/.test(t)) {
    return "Hi! How can I help you today? I can share information about the owner's work and projects, provide contact details, or pass along a message.";
  }
  if (/^(name|your name|what('s| is) your name|who are you|who is this)[?!. ]*$/.test(t)) {
    return `I’m here to help on behalf of ${ownerLabel()}. You can ask about their work, projects, or contact details, or I can pass a message along.`;
  }
  if (/\b(what can you do|what do you do(?: for me)?|how can you help|what can you help me with|what services do you offer)\b/.test(t)) {
    return "I can share information about the owner's work and projects, provide contact details, or pass a message directly to them. What would you like help with?";
  }
  if (/\b(privacy|delete my data|delete my info)\b/.test(t)) return null; // handled elsewhere
  if (/\b(phone|mobile|contact number)\b/.test(t) && t.length < 70) {
    const phone = profileValue(C.PROFILE.contact.phone);
    return phone
      ? `The owner's phone number is ${phone}.`
      : `I don't have a verified phone number for ${ownerLabel()}. Type "message" if you would like me to ask them to contact you.`;
  }
  if (/\b(contact|email|website|phone|reach you|social)\b/.test(t) && t.length < 70) {
    const details = [
      ['Email', profileValue(C.PROFILE.contact.email)],
      ['Phone', profileValue(C.PROFILE.contact.phone)],
      ['Website', profileValue(C.PROFILE.contact.website)],
    ].filter(([, value]) => value);
    if (!details.length) {
      return `I don't have verified contact details for ${ownerLabel()} yet. Type "message" if you would like me to pass a note along.`;
    }
    return `Here are the contact details I have for ${ownerLabel()}:\n${details.map(([label, value]) => `${label}: ${value}`).join('\n')}\n\nType "message" if you would like me to pass a note along.`;
  }
  if (/\b(hours|availability|available|when.*(reply|respond|available))\b/.test(t) && t.length < 80) {
    return `${C.PROFILE.availability}. If you would like, I can take a message and have it passed along.`;
  }
  return null;
}

async function handleFreeform(to, text, options = {}) {
  const direct = faqDirectReply(text);
  if (direct) {
    await safeSend(to, direct);
    return 'faq_direct';
  }

  // Try Gemini first (only AI provider).
  if (config.aiEnabled) {
    if (!config.geminiApiKey) {
      logger.error('ai.missing_gemini_api_key');
    }
    const reply = await generateReplyLimited(text, to, options);
    if (reply) {
      const quick = quickRepliesFor(text);
      if (quick.length) {
        const r = await wa.buttons(to, reply, quick);
        if (!r.ok) await safeSend(to, reply);
      } else {
        await safeSend(to, reply);
      }
      return 'human_reply';
    }
    logger.warn({ from: maskPhone(to), aiEnabled: config.aiEnabled, hasGeminiKey: Boolean(config.geminiApiKey), model: config.geminiModel }, 'ai.reply_unavailable_fallback');
  }

  // Keep the fallback useful without claiming an answer when Gemini is unavailable.
  const fallback = "I’m not able to answer that confidently right now. I can still share information about the owner's work, projects, and contact details, or pass a message to them. What would you prefer?";
  await safeSend(to, fallback);
  return 'human_fallback';
}

function lastMessages(limit = 5) {
  try {
    return messages.listRecent(limit);
  } catch (err) {
    console.error('[bot] could not read messages:', err.message);
    return [];
  }
}

async function handleOwnerCommand(to, text) {
  const parts = text.trim().split(/\s+/);
  const cmd = (parts[0] || '').toLowerCase();
  const arg = parts.slice(1).join(' ').trim();
  if (cmd === '/stats') {
    const m = metrics.snapshot();
    return wa.text(to,
      `📊 *Bot stats*\n${C.LINE}\n` +
      `Messages in: ${m.messagesIn}\nHandled: ${m.messagesHandled}\nSaved messages: ${m.messages}\n` +
      `Flow completed: ${m.messageFlowCompleted}\nFlow abandoned: ${m.messageFlowAbandoned}\n` +
      `Rate limited: ${m.rateLimited}\nAPI failures: ${m.apiFailures}\nDelivery issues: ${m.deliveryFailures}\n` +
      `AI replies: ${m.aiReplies || 0}\nAI failures: ${m.aiFailures || 0}\nHandoffs: ${m.handoffs || 0}\nFollow-ups sent: ${m.followupsSent || 0}\n` +
      `Uptime: ${Math.round(process.uptime())}s`);
  }
  if (cmd === '/inbox' || cmd === '/last') {
    const rows = lastMessages(5);
    if (!rows.length) return wa.text(to, 'Inbox is empty.');
    const body = rows.map((r) => `• ${r.id} [${r.status || 'new'}] (${r.name || 'unknown'})\n  ${String(r.message || '').slice(0, 80)}`).join('\n\n');
    return wa.text(to, `📥 *Recent messages*\n${C.LINE}\n${body}`);
  }
  if (cmd === '/handled') {
    if (!arg) return wa.text(to, 'Usage: /handled <MSG-ID>');
    const ok = messages.markHandled(arg);
    return wa.text(to, ok ? `Marked ${arg} as handled.` : `Could not find ${arg}.`);
  }
  if (cmd === '/delete') {
    if (!arg) return wa.text(to, 'Usage: /delete <MSG-ID>');
    const row = messages.getById(arg);
    if (!row) return wa.text(to, `Could not find ${arg}.`);
    const deleted = typeof messages.deleteById === 'function' ? messages.deleteById(arg) : messages.markHandled(arg);
    return wa.text(to, deleted ? `Deleted ${arg}.` : `Could not delete ${arg}.`);
  }
  if (cmd === '/help' || cmd === '/commands') {
    return wa.text(to, 'Owner commands:\n/stats - bot metrics\n/inbox - last 5 saved messages\n/handled <id> - mark a message handled\n/delete <id> - delete/mark handled\n/help - this message');
  }
  return null;
}

// ---------------- main entry ----------------
async function handleMessage(msg) {
  if (!msg?.from) return;
  return limitByKey(msg.from, () => handleMessageInner(msg));
}

async function handleMessageInner(msg) {
  try {
    const to = msg.from;
    const input = parseInput(msg);
    let t = input.text.toLowerCase();
    const owner = isOwner(to);

    if (isGroupMessage(msg) && config.groupMentionOnly && !isMentioned(msg)) {
      metrics.inc('groupSkips');
      logEvent('group_skipped', { from: maskPhone(to) });
      return;
    }

    logEvent('message_in', { from: maskPhone(to), type: msg.type, hasId: Boolean(input.id), owner });
    void followup.cancel(to);

    const limited = await rateLimit(to);
    if (limited !== 'ok') {
      metrics.inc('rateLimited');
      logEvent('rate_limited', { from: maskPhone(to), reason: limited });
      if (limited === 'limit') {
        await safeSend(to, "You are sending messages a bit quickly. Please wait a moment and try again.");
        return;
      }
    }

    await safeMarkRead(msg.id);

    // Voice note / audio: transcribe, then reply like a normal text message.
    if (input.type === 'audio') {
      if (!config.aiEnabled || !config.geminiApiKey) {
        await safeSend(to, "I got your voice note, but I can’t play it right now. Mind sending it as text? 😊");
        metrics.inc('messagesHandled');
        return;
      }
      const media = await wa.downloadMedia(input.mediaId);
      if (!media.ok) {
        await safeSend(to, "I couldn’t catch that voice note clearly 😅 Can you send it again or type it out?");
        logEvent('audio_download_failed', { from: maskPhone(to), reason: media.error || media.status });
        metrics.inc('messagesHandled');
        return;
      }
      const transcript = await ai.transcribeAudio(media.buffer, media.mimeType);
      if (!transcript) {
        await safeSend(to, "I couldn’t make out that voice note 😅 Can you say it once more, or just type it?");
        metrics.inc('messagesHandled');
        return;
      }
      input.text = transcript;
      t = transcript.toLowerCase();
      logEvent('audio_transcribed', { from: maskPhone(to) });
      if (config.ownerPhone && !owner) {
        const label = config.replyLanguageMode === 'english_only'
          ? 'Voice note transcript (original language, for owner review):'
          : 'Voice note transcript:';
        await wa.text(config.ownerPhone, `🎙️ *Voice note from +${to}*
${label}
${transcript.slice(0, 500)}`);
      }
    }

    // Privacy: allow users to delete their stored data.
    if (/^(delete my data|delete my info|privacy)$/i.test(input.text.trim())) {
      if (/^privacy$/i.test(input.text.trim())) {
        await safeSend(to, config.privacyNotice);
      } else {
        memory.remove(to);
        ai.clearHistory(to);
        const deleted = messages.deleteForPhone(to);
        await sessions.clear(to);
        await safeSend(to, `Your saved conversation data has been removed.${deleted ? ` (${deleted} message record(s) deleted)` : ''}`);
      }
      metrics.inc('messagesHandled');
      return;
    }

    if (owner && t.startsWith('/')) {
      const handled = await handleOwnerCommand(to, t);
      if (handled) {
        metrics.inc('messagesHandled');
        logEvent('owner_command', { from: maskPhone(to), command: t.split(/\s+/)[0] });
        return;
      }
    }

    const mediaOnly = ['image', 'video', 'document'].includes(input.type) && !input.text;
    if (input.unsupported || mediaOnly) {
      metrics.inc('messagesHandled');
      await safeSend(to, "I can only read text or voice notes at the moment. Please send your message as text and I will assist you.");
      if (config.ownerPhone && !owner) {
        await wa.text(config.ownerPhone,
          `🔔 *Non-text message received*
From: +${to}
Type: ${input.mediaType || input.type}
Message ID: ${msg.id || '-'}

(Ask them to send a text message, or follow up directly.)`);
      }
      logEvent('unsupported_message', { from: maskPhone(to), mediaType: input.mediaType || input.type });
      return;
    }

    if (/^(cancel|stop|exit|reset)$/i.test(t) || input.id === 'cancel') {
      const session = await sessions.get(to);
      if (session) {
        await sessions.clear(to);
        metrics.inc('messageFlowAbandoned');
        await safeSend(to, 'No problem, I have cancelled that. How else may I assist you?');
        logEvent('flow_cancelled', { from: maskPhone(to), step: session.step });
      } else {
        await safeSend(to, 'There is nothing to cancel right now. How may I assist you?');
      }
      metrics.inc('messagesHandled');
      return;
    }

    let intent = MENU_IDS.has(input.id) ? input.id : null;
    const session = await sessions.get(to);

    // Inside a flow, free text answers the current question; only "menu"/a menu tap breaks out.
    if (!intent && (!session || t === 'menu')) intent = keywordIntent(t);

    if (intent && session) {
      await sessions.clear(to);
      metrics.inc('messageFlowAbandoned');
      logEvent('flow_abandoned', { from: maskPhone(to), step: session.step, reason: 'menu_intent' });
    }

    if (!intent && session) {
      await continueMessageFlow(to, session, input);
      metrics.inc('messagesHandled');
      void followup.schedule(to, "Just checking in. If you would like to continue, I am here to assist you.");
      return;
    }

    if (!intent && isUrgent(input.text) && !owner) {
      const outcome = await handleUrgentHandoff(to, input.text);
      metrics.inc('messagesHandled');
      logEvent('handled', { from: maskPhone(to), intent: outcome });
      return;
    }

    let outcome = intent || 'freeform';
    switch (intent) {
      case 'menu':
        await sendMenu(to);
        void followup.cancel(to);
        break;
      case 'message':
        await startMessageFlow(to);
        outcome = 'message_flow_start';
        void followup.cancel(to);
        break;
      default: {
        const options = { away: !isWithinBusinessHours(), sentiment: detectSentiment(input.text) };
        outcome = await handleFreeform(to, input.text, options);
        void followup.schedule(to);
      }
    }

    metrics.inc('messagesHandled');
    logEvent('handled', { from: maskPhone(to), intent: outcome });
  } catch (err) {
    console.error('[bot] handleMessage failed:', err);
    try {
      const to = msg?.from;
      if (to) await wa.text(to, "I apologize, but something went wrong on my side. Please try again in a moment.");
    } catch (_) {
      // last resort: nothing more we can do
    }
  }
}

// ---------------- leave-a-message flow ----------------
async function startMessageFlow(to) {
  await sessions.set(to, { step: 'name', data: {}, ts: Date.now() });
  await safeSend(to, "Certainly. I can pass your message along. May I have your name, please?\n_(Type cancel at any time to stop.)_");
}

async function continueMessageFlow(to, s, input) {
  const text = input.text;
  const t = text.toLowerCase();
  const d = s.data;

  switch (s.step) {
    case 'name':
      if (text.length < 2) return safeSend(to, 'Please provide your name.');
      if (text.length > MAX_NAME_LEN) return safeSend(to, `Please keep your name under ${MAX_NAME_LEN} characters.`);
      d.name = text;
      s.step = 'contact';
      await sessions.set(to, s);
      return safeSend(to, `Thank you, ${d.name}. What is the best way to reach you (email or phone number)?\n\n_Type skip if you prefer not to share contact details._`);

    case 'contact': {
      if (t !== 'skip' && text.length > MAX_CONTACT_LEN) {
        return safeSend(to, `Please keep contact details under ${MAX_CONTACT_LEN} characters, or type skip.`);
      }
      d.contact = (t === 'skip' || !text) ? '' : text;
      s.step = 'message';
      await sessions.set(to, s);
      return safeSend(to, 'Thank you. Please share the message you would like me to pass along.');
    }

    case 'message':
      if (text.length < 2) return safeSend(to, 'Please provide a brief message so I can pass it along.');
      if (text.length > MAX_MESSAGE_LEN) return safeSend(to, `Please keep your message under ${MAX_MESSAGE_LEN} characters (current length: ${text.length}).`);
      d.message = text;
      s.step = 'confirm';
      await sessions.set(to, s);
      return followUpButtonsOrConfirm(to, summary(d) + '\n\nGood to send?');

    case 'confirm':
      if (input.id === 'confirm' || /^(yes|y|confirm|ok|okay|send)$/i.test(text)) return finalise(to, s);
      return followUpButtonsOrConfirm(to, 'Please confirm: would you like me to send this message, or cancel it?');

    default:
      await sessions.clear(to);
      metrics.inc('messageFlowAbandoned');
      return safeSend(to, "Let's start over. How may I assist you?");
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
  await sessions.clear(to);
  const d = s.data;
  const id = `MSG-${randomBytes(4).toString('hex').toUpperCase()}`;

  const saved = await messages.saveMessage({
    id,
    phone: to,
    name: d.name,
    contact: d.contact || '',
    message: d.message,
    createdAt: new Date().toISOString(),
  });

  const warn = saved ? '' : '\n\n_(There was an issue saving this message on my side, but it may still have been delivered.)_';
  await safeSend(to,
    `Your message has been received. I will get back to you as soon as possible.
Reference: *${id}*

${summary(d)}${warn}`);

  if (config.ownerPhone && !isOwner(to)) {
    await wa.text(config.ownerPhone, `🔔 *New message ${id}*\n📱 +${to}\n\n${summary(d)}`);
  }

  metrics.inc('messageFlowCompleted');
  logEvent('message_saved', { from: maskPhone(to), id, saved: Boolean(saved) });
}

function setRateLimitEnabled(v) { rateLimitEnabled = Boolean(v); rate.clear(); }
function clearRateLimits() { rate.clear(); }

module.exports = { handleMessage, parseInput, keywordIntent, _test: { rateLimit, summary, lastMessages, setRateLimitEnabled, clearRateLimits } };
