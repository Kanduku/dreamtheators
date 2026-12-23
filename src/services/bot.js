const { createHash, randomBytes } = require('crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const wa = require('./whatsapp');
const messages = require('./messages');
const sessions = require('./sessions');
const config = require('../config');
const metrics = require('./metrics');
const C = require('../data/content');
const ai = require('./ai');
const nlu = require('./nlu');
const followup = require('./followup');
const memory = require('./memory');
const knowledge = require('./knowledge');
const records = require('./records');
const availability = require('./availability');
const mongo = require('./mongo');
const { maskPhone } = require('../utils/format');
const { logger } = require('../utils/logger');
const { redactSensitiveText } = require('../utils/privacy');

const { createLimiter, limitByKey } = require('../utils/limit');
const aiLimit = createLimiter(config.aiConcurrency);
const waLimit = createLimiter(config.waSendConcurrency);
const currentUserText = new Map();
const localHandoffs = new Set();
const fallbackPrompts = new Map();

async function generateReplyLimited(text, from, opts) { return aiLimit(() => ai.generateReply(text, from, opts)); }
async function safeSendLimited(to, body) { return waLimit(() => safeSend(to, body)); }

const MAX_NAME_LEN = 80;
const MAX_MESSAGE_LEN = 1000;
const MAX_CONTACT_LEN = 120;
const CURRENT_TEXT_TTL_MS = 10 * 60 * 1000;
const FALLBACK_PROMPT_TTL_MS = 60 * 60 * 1000;

// In-process rate limit; durable sender ordering is enforced by the Mongo queue worker.
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 12;
const RATE_MIN_INTERVAL_MS = 1200;
const rate = new Map();
let rateLimitEnabled = process.env.NODE_ENV !== 'test';

async function rateLimit(phone) {
  if (!rateLimitEnabled) return 'ok';
  const key = String(phone || 'unknown');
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
  const ctx = typeof replyContext?.getStore === 'function' ? replyContext.getStore() : null;
  const correlationId = ctx?.correlationId || ctx?.message?.correlation_id || ctx?.message?.correlationId || null;
  const payload = { ts: new Date().toISOString(), event, ...(correlationId ? { correlationId } : {}), ...fields };
  console.log('[bot] ' + JSON.stringify(payload));
}

function normalizePhone(value) {
  return String(value || '').replace(/\D/g, '');
}

function isFallbackDecline(text) {
  return /^(?:no|nope|nah|no thanks|no thank you|not now|nothing|i(?:'m| am) good|that's all|that is all|never mind|nevermind|ledu|vaddu|oddu)[!. ]*$/i.test(String(text || '').trim());
}

function rememberFallbackPrompt(phone) {
  const now = Date.now();
  for (const [key, value] of fallbackPrompts) {
    if (now - value.ts > FALLBACK_PROMPT_TTL_MS) fallbackPrompts.delete(key);
  }
  if (fallbackPrompts.size >= 2000) {
    const oldest = [...fallbackPrompts.entries()].sort((a, b) => a[1].ts - b[1].ts);
    for (const [key] of oldest.slice(0, fallbackPrompts.size - 1999)) fallbackPrompts.delete(key);
  }
  fallbackPrompts.set(String(phone), { ts: now });
}

function isOwner(from) {
  return Boolean(config.ownerPhone) && normalizePhone(from) === normalizePhone(config.ownerPhone);
}

const REPLY_CLAIM_TTL_MS = 15 * 60 * 1000;
const IGNORE_NOTICE_TTL_MS = 60 * 60 * 1000;
const replyContext = new AsyncLocalStorage();
const replyClaims = new Map();

function markReplySent() {
  const context = replyContext.getStore();
  if (context) context.sent = true;
}

function cleanupClaims(now = Date.now()) {
  if (replyClaims.size <= 1000) return;
  for (const [key, value] of replyClaims) {
    if (value.expiresAt <= now) replyClaims.delete(key);
  }
}

// Atomically claim a key. Expired claims are reusable; live claims are not.
async function claimOnce(key, ttlMs = REPLY_CLAIM_TTL_MS) {
  if (!key) return { ok: true, token: null };
  const token = randomBytes(16).toString('hex');
  const now = Date.now();

  if (mongo.isEnabled()) {
    const expiresAt = new Date(now + ttlMs);
    try {
      const result = await (await mongo.collection('dedupe_keys')).updateOne(
        { _id: key, $or: [{ expiresAt: { $lte: new Date(now) } }, { expiresAt: { $exists: false } }] },
        {
          $set: { expiresAt, token, status: 'claimed', updated_at: new Date(now) },
          $setOnInsert: { created_at: new Date(now), kind: key.split(':')[0] },
        },
        { upsert: true },
      );
      if (result.upsertedCount || result.modifiedCount || result.matchedCount) return { ok: true, token };
      return { ok: false, token: null };
    } catch (err) {
      if (err.code === 11000) return { ok: false, token: null };
      // Mongo is unavailable: still dedupe inside this process instead of replying twice.
      logger.warn({ kind: key.split(':')[0], err: err.name, code: err.code }, 'reply_claim_local_fallback');
    }
  }

  cleanupClaims(now);
  const existing = replyClaims.get(key);
  if (existing && existing.expiresAt > now) return { ok: false, token: null };
  replyClaims.set(key, { token, expiresAt: now + ttlMs });
  return { ok: true, token };
}

async function releaseClaim(key, token) {
  if (!key || !token) return;
  // Clear the local fallback too: Mongo may have been unavailable when the claim was made.
  const existing = replyClaims.get(key);
  if (existing?.token === token) replyClaims.delete(key);
  if (mongo.isEnabled()) {
    try {
      await (await mongo.collection('dedupe_keys')).deleteOne({ _id: key, token });
    } catch (err) {
      logger.warn({ kind: key.split(':')[0], err: err.name, code: err.code }, 'reply_claim_release_failed');
    }
  }
}

function replyClaimKey(msg) {
  return msg?.id ? `reply:${String(msg.id)}` : null;
}

function ignoredNoticeKey(to, ignored) {
  const detail = `${ignored.reason}:${ignored.detail || ''}`;
  const hash = createHash('sha256').update(detail).digest('hex').slice(0, 16);
  return `ignored:${normalizePhone(to) || 'unknown'}:${hash}`;
}

async function sendOwnerNoticeOnce(key, to, body, ttlMs = REPLY_CLAIM_TTL_MS) {
  if (!to) return false;
  const claim = await claimOnce(key, ttlMs);
  if (!claim.ok) {
    metrics.inc('noticesThrottled');
    return false;
  }
  try {
    await reliableText(to, body);
    return true;
  } catch (err) {
    await releaseClaim(key, claim.token);
    throw err;
  }
}

const STRUCTURED_MESSAGE_TYPES = new Set([
  'interactive', 'button', 'audio', 'voice', 'image', 'video', 'document',
  'reaction', 'sticker', 'location', 'system', 'order', 'unsupported',
  'poll', 'event', 'chat_change', 'contacts_array', 'ephemeral',
  'missed_call', 'call', 'contacts', 'album',
]);

function textValue(value) {
  if (typeof value === 'string') return value.trim();
  return String(value?.body ?? value?.text ?? value?.caption ?? '').trim();
}

function quotedTextFrom(msg) {
  const context = msg?.context || {};
  const quoted = context.quoted || context.quoted_message || {};
  return textValue(context.quoted_text)
    || textValue(quoted.text)
    || textValue(quoted.body)
    || textValue(quoted.caption)
    || '';
}

function parseInput(msg) {
  const type = String(msg?.type || '').toLowerCase();
  const body = textValue(msg?.text);
  const quotedText = quotedTextFrom(msg);
  const text = [quotedText, body].filter(Boolean).join('\n').trim();

  // Cloud API messages occasionally arrive with a body but no/odd type. Prefer the body.
  if (type === 'text' || (body && !STRUCTURED_MESSAGE_TYPES.has(type))) {
    return { id: null, text, rawText: body, quotedText, type: 'text' };
  }
  if (type === 'interactive' || msg?.interactive) {
    const r = msg.interactive?.list_reply || msg.interactive?.button_reply || {};
    return { id: r.id || null, text: (r.title || '').trim(), rawText: (r.title || '').trim(), type: 'interactive' };
  }
  if (type === 'button' || msg?.button) {
    const text = (msg.button?.text || '').trim();
    return { id: msg.button?.payload || null, text, rawText: text, type: 'button' };
  }
  if (type === 'audio' || type === 'voice' || msg?.audio || msg?.voice) {
    const a = msg.audio || msg.voice || {};
    return { id: null, text: '', rawText: '', type: 'audio', mediaId: a.id, mimeType: a.mime_type || 'audio/ogg' };
  }
  if (type === 'image' || msg?.image) {
    const caption = (msg.image?.caption || '').trim();
    return { id: null, text: caption, rawText: caption, type: 'image', mediaId: msg.image?.id, mimeType: msg.image?.mime_type || 'image/jpeg' };
  }
  if (type === 'video' || msg?.video) {
    const caption = (msg.video?.caption || '').trim();
    return { id: null, text: caption, rawText: caption, type: 'video', mediaId: msg.video?.id };
  }
  if (type === 'document' || msg?.document) {
    const caption = (msg.document?.caption || '').trim();
    return { id: null, text: caption, rawText: caption, type: 'document', mediaId: msg.document?.id };
  }
  return { id: null, text: '', rawText: '', type: type || 'unknown', unsupported: true, mediaType: type || msg?.type || 'unknown' };
}

function isForwardedMessage(msg) {
  const context = msg?.context || {};
  return context.forwarded === true
    || context.forwarded === 'true'
    || Boolean(context.forwarded_from)
    || msg?.forwarded === true;
}

const SHORT_LINK_PATTERN = /https?:\/\/(?:www\.)?(?:onelink\.me|bit\.ly|tinyurl\.com|t\.co|tiny\.cc|is\.gd)\/\S+/i;
const PROMO_PATTERN = /(?:follow[- ]?up of your recent session|limited[- ]?(?:time|period)|special offer|discount|offer(?:s)? (?:only|ends|valid)|click here to (?:claim|register|join|get|know more)|join (?:our|the) (?:webinar|course|group|telegram)|free (?:course|trial|webinar|session|class|guide)|register now|last chance|buy now|astro[l]?okal|buy\s*1\s*get\s*1)/i;

function isPromotionalText(text) {
  const body = String(text || '').trim();
  if (!body) return false;
  return SHORT_LINK_PATTERN.test(body) || PROMO_PATTERN.test(body);
}

function isOptOutCommand(text) {
  return /^(?:stop|unsubscribe|cancel messages|opt out|remove me|no more messages|do not message me|don't message me)[!. ]*$/i.test(String(text || '').trim());
}

function classifyIgnorableMessage(msg, input) {
  // Opt-out keywords are valid commands even when a promo says "unsubscribe".
  if (isOptOutCommand(input.rawText || input.text)) return null;
  if (isForwardedMessage(msg)) {
    return { reason: 'forwarded', detail: input.rawText ? 'text' : (input.mediaType || input.type || msg?.type || 'unknown') };
  }
  if (input.unsupported) {
    return { reason: 'unsupported', detail: input.mediaType || input.type || msg?.type || 'unknown' };
  }
  if (isPromotionalText(input.rawText)) {
    return { reason: 'promo', detail: createHash('sha256').update(input.rawText).digest('hex').slice(0, 16) };
  }
  // Images are handled by their own AI/owner branch; only silent media types are ignored here.
  const mediaOnly = ['video', 'document'].includes(input.type) && !input.text;
  if (mediaOnly) return { reason: 'media_only', detail: input.type };
  return null;
}

async function handleIgnoredMessage(to, msg, input, ignored, owner) {
  metrics.inc('messagesHandled');
  metrics.inc('messagesIgnored');
  logEvent('message_ignored', {
    from: maskPhone(to),
    reason: ignored.reason,
    mediaType: ignored.detail,
    messageId: msg?.id || '-',
  });

  if (config.ownerPhone && !owner) {
    // Owner alerts must never become a customer-facing fallback or a second reply.
    try {
      await sendOwnerNoticeOnce(
        ignoredNoticeKey(to, ignored),
        config.ownerPhone,
        `🔔 *Ignored message*\nFrom: +${to}\nReason: ${ignored.reason}\nType: ${ignored.detail}\nMessage ID: ${msg?.id || '-'}\n\nNo automated reply was sent.`,
        IGNORE_NOTICE_TTL_MS,
      );
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'ignored_owner_notice_failed');
    }
  }
}

const MENU_IDS = new Set(['about', 'projects', 'contact', 'message', 'help', 'menu']);

function keywordIntent(t, analysis = nlu.analyze(t)) {
  if (analysis.confidence < 0.85) return null;
  const actionIntents = {
    menu: 'menu',
    help: 'help',
    owner_profile: 'about',
    projects: 'projects',
    contact: 'contact',
    message_request: 'message',
    appointment_request: 'appointment',
  };
  return actionIntents[analysis.intent] || null;
}

function menuText() {
  return 'What would you like help with?\nReply with: *about*, *projects*, *contact*, *appointment*, *message*, or *help*.\nOr type your question.';
}

async function sendMenu(to) {
  const result = await safeList(to, {
    header: `✨ ${C.PROFILE.botName} ✨`,
    body: C.text.welcome,
    footer: C.PROFILE.tagline,
    button: 'View Options',
    title: 'What would you like?',
    rows: C.menuRows,
  });
  if (!result.ok) {
    console.warn('[bot] list menu failed, falling back to text menu');
    await safeSend(to, menuText());
  }
  return result;
}

async function safeMarkRead(messageId) {
  if (!messageId) return;
  try {
    const result = await wa.markRead(messageId);
    if (!result?.ok) {
      logger.warn({ status: result?.status, error: result?.data?.error?.message || result?.error, code: result?.data?.error?.code }, 'whatsapp.mark_read_failed');
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'whatsapp.mark_read_failed');
  }
}

function getCurrentUserText(phone) {
  const key = String(phone);
  const entry = currentUserText.get(key);
  if (!entry || Date.now() - entry.createdAt > CURRENT_TEXT_TTL_MS) {
    currentUserText.delete(key);
    return '';
  }
  return entry.text;
}

async function safeSend(to, body, options = {}) {
  const source = getCurrentUserText(to);
  const localized = options.localize === false ? ai.sanitizeReply(body) : await ai.localizeText(body, source);
  const result = await reliableText(to, localized);
  if (options.logConversation !== false) await logConversationSafely(to, 'assistant', localized);
  return result;
}

async function safeButtons(to, body, buttons, options = {}) {
  const source = getCurrentUserText(to);
  const strings = await ai.localizeTexts([options.localize === false ? '' : body, ...buttons.map((button) => button.title)], source);
  const localizedBody = options.localize === false ? ai.sanitizeReply(body) : strings[0];
  const localizedButtons = buttons.map((button, index) => ({ ...button, title: strings[index + 1] }));
  const result = await wa.buttons(to, localizedBody, localizedButtons);
  if (result.ok) markReplySent();
  if (result.ok && options.logConversation !== false) await logConversationSafely(to, 'assistant', localizedBody);
  return result;
}

async function safeList(to, options) {
  const source = getCurrentUserText(to);
  const strings = await ai.localizeTexts([
    options.header || '',
    options.body || '',
    options.footer || '',
    options.button || '',
    options.title || '',
    ...options.rows.flatMap((row) => [row.title || '', row.description || '']),
  ], source);
  const rows = options.rows.map((row, index) => ({
    ...row,
    title: strings[5 + index * 2],
    ...(row.description ? { description: strings[6 + index * 2] } : {}),
  }));
  const [header, body, footer, button, title] = strings;
  const result = await wa.list(to, {
    header: options.header ? header : null,
    body,
    footer: options.footer ? footer : null,
    button,
    title,
    rows,
  });
  if (result.ok) markReplySent();
  if (result.ok) await logConversationSafely(to, 'assistant', body);
  return result;
}

async function logConversationSafely(phone, role, text) {
  try {
    await records.recordConversation(phone, role, text);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'conversation.persist_failed');
  }
}

async function setCurrentUserText(phone, text) {
  currentUserText.set(String(phone), { text: redactSensitiveText(text).slice(0, 1200), createdAt: Date.now() });
  if (currentUserText.size > 3000) currentUserText.delete(currentUserText.keys().next().value);
  await logConversationSafely(phone, 'user', text);
}

async function reliableText(to, body) {
  const result = await wa.text(to, body);
  if (!result.ok) {
    logger.error({ to: maskPhone(to), status: result.status, code: result.data?.error?.code, error: result.data?.error?.message || result.error }, 'whatsapp.send_failed');
    throw Object.assign(new Error('WhatsApp message delivery failed'), {
      name: 'WhatsAppDeliveryError',
      code: result.status || result.error || 'send_failed',
    });
  }
  markReplySent();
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

function zonedDateParts(date, timeZone = config.businessTz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
}

function localDateTimeToUtc(year, month, day, hour, minute, timeZone = config.businessTz) {
  const desired = Date.UTC(year, month - 1, day, hour, minute);
  let timestamp = desired;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = zonedDateParts(new Date(timestamp), timeZone);
    const actual = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
    );
    timestamp += desired - actual;
  }
  return new Date(timestamp);
}

function parseReminderDueAt(text, now = new Date()) {
  const source = String(text || '').toLowerCase();
  const relative = source.match(/\bin\s+(\d+)\s+(minutes?|mins?|hours?|hrs?|days?)\b/i);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2].toLowerCase();
    const multiplier = /^m/.test(unit) ? 60000 : /^h/.test(unit) ? 3600000 : 86400000;
    const due = new Date(now.getTime() + amount * multiplier);
    return due.getTime() > now.getTime() ? due : null;
  }

  const timeMatch = source.match(/\b(?:at\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\b(?:at\s*)?([01]?\d|2[0-3]):([0-5]\d)\b/i);
  if (!timeMatch) return null;
  let hour = Number(timeMatch[1] || timeMatch[4]);
  const minute = Number(timeMatch[2] || timeMatch[5] || 0);
  const meridiem = (timeMatch[3] || '').toLowerCase();
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem === 'pm' ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return null;

  const localNow = zonedDateParts(now);
  let year = Number(localNow.year);
  let month = Number(localNow.month);
  let day = Number(localNow.day);
  const isoDate = source.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  const slashDate = source.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/);
  if (isoDate) {
    year = Number(isoDate[1]);
    month = Number(isoDate[2]);
    day = Number(isoDate[3]);
  } else if (slashDate) {
    day = Number(slashDate[1]);
    month = Number(slashDate[2]);
    year = Number(slashDate[3]);
  } else if (/\btomorrow\b/.test(source)) {
    const tomorrow = new Date(Date.UTC(year, month - 1, day + 1));
    year = tomorrow.getUTCFullYear();
    month = tomorrow.getUTCMonth() + 1;
    day = tomorrow.getUTCDate();
  } else if (/\bnext\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(source)) {
    const target = source.match(/\bnext\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/)[1];
    const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const currentDay = weekdays.indexOf(localNow.weekday.toLowerCase().slice(0, 3));
    const targetDay = weekdays.findIndex((weekday) => target.startsWith(weekday));
    const delta = ((targetDay - currentDay + 7) % 7) || 7;
    const nextDay = new Date(Date.UTC(year, month - 1, day + delta));
    year = nextDay.getUTCFullYear();
    month = nextDay.getUTCMonth() + 1;
    day = nextDay.getUTCDate();
  } else if (/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(source)) {
    const target = source.match(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/)[1];
    const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const currentDay = weekdays.indexOf(localNow.weekday.toLowerCase().slice(0, 3));
    const targetDay = weekdays.findIndex((weekday) => target.startsWith(weekday));
    const delta = (targetDay - currentDay + 7) % 7;
    const targetDate = new Date(Date.UTC(year, month - 1, day + delta));
    year = targetDate.getUTCFullYear();
    month = targetDate.getUTCMonth() + 1;
    day = targetDate.getUTCDate();
  } else if (!/\btoday\b/.test(source)) {
    return null;
  }

  const checkedDate = new Date(Date.UTC(year, month - 1, day));
  if (checkedDate.getUTCFullYear() !== year || checkedDate.getUTCMonth() !== month - 1 || checkedDate.getUTCDate() !== day) return null;
  const due = localDateTimeToUtc(year, month, day, hour, minute);
  return due.getTime() > now.getTime() ? due : null;
}

function splitReminderTask(text) {
  let source = String(text || '').trim();
  const prefix = source.match(/^(?:in\s+\d+\s+(?:minutes?|mins?|hours?|hrs?|days?)|today|tomorrow|on\s+\d{4}-\d{1,2}-\d{1,2}|on\s+\d{1,2}[/-]\d{1,2}[/-]\d{4}|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))(?:\s+at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?\s+(?:to\s+)?([\s\S]+)$/i);
  if (prefix) return prefix[1].trim();
  const marker = source.match(/\b(?:today|tomorrow|on\s+\d{4}-\d{1,2}-\d{1,2}|on\s+\d{1,2}[/-]\d{1,2}[/-]\d{4}|in\s+\d+\s+(?:minutes?|mins?|hours?|hrs?|days?)|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i);
  if (marker) source = source.slice(0, marker.index);
  return source.replace(/\s+at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?$/i, '').trim();
}

function containsDateTime(text) {
  const source = String(text || '');
  const hasDate = /\b(today|tomorrow|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hoy|mañana|kal|aaj|lunes|martes|miércoles|jueves|viernes|sábado|domingo|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{4})\b/i.test(source);
  const hasTime = /\b(?:at\s*)?(?:[01]?\d|2[0-3])(?::[0-5]\d)?\s*(?:am|pm)\b|\b(?:[01]?\d|2[0-3]):[0-5]\d\b/i.test(source);
  return hasDate && hasTime;
}

function extractAppointmentDateTime(text) {
  const source = String(text || '');
  const date = source.match(/\b(?:today|tomorrow|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hoy|mañana|kal|aaj|lunes|martes|miércoles|jueves|viernes|sábado|domingo|on\s+\d{4}-\d{1,2}-\d{1,2}|on\s+\d{1,2}[/-]\d{1,2}[/-]\d{4}|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{4})\b/i);
  const time = source.match(/\b(?:at\s*)?(?:[01]?\d|2[0-3])(?::[0-5]\d)?\s*(?:am|pm)\b|\b(?:[01]?\d|2[0-3]):[0-5]\d\b/i);
  if (!date || !time) return '';
  return `${date[0].replace(/^on\s+/i, '')} at ${time[0].replace(/^at\s*/i, '')}`;
}

function serviceFromRequest(text) {
  return String(text || '')
    .replace(/\b(?:i|want|would|like|to|reservar|agendar|cita|reuni[oó]n)\b/gi, ' ')
    .replace(/\b(?:please|can you|could you|book|schedule|arrange|request|make|fix|set up|an?|appointment|meeting|call|for|me|the|owner|at|time|tome|date|day|slot|slots|available)\b/gi, ' ')
    .replace(/\b(?:today|tomorrow|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{4}-\d{1,2}-\d{1,2})\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
  localHandoffs.add(String(to));
  if (mongo.isEnabled()) {
    try {
      await records.setHandoff(to, 'urgent, sensitive, complex, or human assistance requested');
    } catch (err) {
      logger.error({ err: err.name, code: err.code }, 'handoff.persist_failed');
    }
  }

  const canNotifyOwner = Boolean(config.ownerPhone) && !isOwner(to);
  // One acknowledgement. Reply dedupe by WhatsApp message ID prevents a second one on retry.
  await safeSend(to, canNotifyOwner
    ? 'I’ve flagged this as urgent and paused automated replies. The owner will take it from here. If this is about an appointment, send your preferred day and time.'
    : 'This needs a person to help, but I cannot notify the owner from this chat. Automated replies are paused; please contact the owner directly.');

  if (canNotifyOwner) {
    const message = replyContext.getStore()?.message;
    const noticeKey = `notice:urgent:${normalizePhone(to) || 'unknown'}:${String(message?.id || 'manual')}`;
    try {
      await sendOwnerNoticeOnce(noticeKey, config.ownerPhone,
        `🔴 *Urgent / human request*\nFrom: +${to}\nMessage: ${String(text || '').slice(0, 400)}\nMessage ID: ${message?.id || '-'}\n\nReply to them directly on WhatsApp.`);
    } catch (err) {
      // The customer has already been acknowledged; do not send an error fallback.
      logger.warn({ err: err.name, code: err.code }, 'urgent_owner_notice_failed');
    }
  }

  try {
    await knowledge.recordUnanswered({ phone: to, text, category: 'human handoff', reason: 'urgent or human assistance requested' });
  } catch (err) {
    logger.warn({ err: err.name, code: err.code }, 'handoff.record_unanswered_failed');
  }
  return 'urgent_handoff';
}

function profileValue(value) {
  const text = String(value || '').trim();
  return text && !/(your name|your@email|your-website|yourname|example\.com|x{3,}|project one|project two|short description|usually replies within a few hours)/i.test(text)
    ? text
    : '';
}

function ownerLabel() {
  return profileValue(C.PROFILE.ownerName) || 'the owner';
}

function faqDirectReply(text) {
  const t = nlu.normalizeText(text).toLowerCase();
  if (!t) return null;
  if (/^(hi|hello|hey|good morning|good afternoon|good evening)( there)?[!. ]*$/.test(t)) {
    return "Hi! How can I help? You can ask about the owner's work, projects, or contact details.";
  }
  if (/^(name|your name|what('s| is) your name|who are you|who is this)[?!. ]*$/.test(t)) {
    return `I’m here to help on behalf of ${ownerLabel()}. You can ask about their work, projects, or contact details, or I can pass a message along.`;
  }
  if (/^(what more|what else|tell me more|more details|more information|anything else)[?.! ]*$/.test(t)) {
    const role = profileValue(C.PROFILE.role).replace(/\s*\/\s*/g, ' and ');
    const projects = C.PROFILE.projects
      .filter((project) => !/(project one|project two|short description|example\.com)/i.test(`${project.name} ${project.desc} ${project.link}`))
      .map((project) => project.name);
    if (projects.length) return `I can tell you more about ${projects.join(', ')}. Which project interests you?`;
    if (role) return `The owner works as a ${role.toLowerCase()}. I don’t have more verified project details to share, but I can provide contact information or pass a question along. Which would help?`;
    return `I can share verified details about the owner's work or contact information, or pass a question along. What would you like to know more about?`;
  }
  if (/^(?:i want|i would like|i'd like)\s+to\s+(?:talk|chat)\s+(?:with|to)\s+you[?.! ]*$/i.test(t)) {
    return 'Of course—what would you like to talk about? I can also pass a message to the owner if you would like to speak with them.';
  }
  if (/\b(what do you do for work|what kind of work do you do|what is your work|what does (the )?owner do|what is the owner's (job|profession))\b/.test(t)) {
    const role = profileValue(C.PROFILE.role).replace(/\s*\/\s*/g, ' and ');
    const about = profileValue(C.PROFILE.about);
    const projects = C.PROFILE.projects
      .filter((project) => !/(project one|project two|short description|example\.com)/i.test(`${project.name} ${project.desc} ${project.link}`))
      .map((project) => project.name);
    const details = [];
    if (role) details.push(`I’m a ${role.toLowerCase()}.`);
    if (about) details.push(about);
    if (projects.length) details.push(`My projects include ${projects.join(', ')}.`);
    if (!details.length) {
      return `I don’t have enough verified information about the owner's work to answer accurately yet. I can share contact details or pass your question along.`;
    }
    return `${details.join(' ')} I can share more about a specific project or help with an inquiry. What would you like to know?`;
  }
  if (/\b(what do you do(?: for me)?|what c(?:an|a)n? you do(?: for me)?|how can you help(?: me)?|what can you help me with|what services do you (?:offer|provide))\b/.test(t)) {
    return "I answer questions about the owner's work, projects, and contact details; I can pass along a message; and I can collect appointment requests. For an appointment, send your preferred date and time — the owner must confirm it. What would help?";
  }
  if (/\b(privacy|delete my data|delete my info)\b/.test(t)) return null; // handled elsewhere
  if (/^(?:where are you|where is the owner|where are you located|what is your location|where do you live)[?!. ]*$/i.test(t)) {
    const location = profileValue(C.PROFILE.location);
    if (!location) return 'I don’t have confirmed location details to share. I can pass a question to the owner.';
    return /^india$/i.test(location)
      ? 'The listed location is India; no city is specified.'
      : `The owner is based in ${location}.`;
  }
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
  if (/\b(hours|availability|available|free time|when.*(reply|respond|available|free))\b/.test(t) && t.length < 80) {
    const configured = profileValue(C.PROFILE.availability);
    const timing = configured
      ? `${configured} `
      : 'I check messages here as they arrive and reply as soon as I can. ';
    return `${timing}For an appointment, send your preferred date and time; the owner must confirm the slot.`;
  }
  return null;
}

function recordDatabaseUnavailable(to) {
  return safeSend(to, 'I can’t check or save that record right now. Please try again later.');
}

async function notifyBookingStatus(booking, status) {
  const recent = await records.recentConversation(booking.phone, 6);
  const source = getCurrentUserText(booking.phone) || recent.find((row) => row.role === 'user')?.text || '';
  const text = status === 'confirmed'
    ? `Your appointment request ${booking._id} is confirmed by the owner${booking.preferred_date_time ? ` for ${booking.preferred_date_time}` : ''}.`
    : `The owner has cancelled appointment request ${booking._id}.`;
  const localized = await ai.localizeText(text, source);
  await reliableText(booking.phone, localized);
  await logConversationSafely(booking.phone, 'assistant', localized);
}

function resumeAutomatedReplies(phone) {
  localHandoffs.delete(String(phone));
}

async function handleRecordRequest(to, text) {
  const source = redactSensitiveText(text).trim();
  const saveItemMatch = source.match(/^(?:save|remember|add|create)(?:\s+this)?\s+(?:a\s+)?(note|task)\s*[:\-]?\s*([\s\S]+)$/i);
  const reminderMatch = source.match(/^remind me to\s+([\s\S]+)$/i);
  if (saveItemMatch || reminderMatch) {
    const kind = reminderMatch ? 'task' : saveItemMatch[1].toLowerCase();
    const content = reminderMatch ? reminderMatch[1] : saveItemMatch[2];
    try {
      const saved = await records.saveItem(to, content, kind);
      await safeSend(to, `Saved your ${kind}. Reference: ${saved._id}`);
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'records.save_item_failed');
      await recordDatabaseUnavailable(to);
    }
    return true;
  }

  if (/^(?:(?:show|list|dikhaiye|dikhao|batao)\s+)?(?:(?:my|mere|meri|मेरे|मेरी)\s+)?(?:saved\s+)?(?:notes|tasks|कार्य|नोट्स)(?:\s+(?:show|list|dikhaiye|dikhao|बताना|दिखाओ))?$/i.test(source)) {
    const kind = /\btasks\b|कार्य/i.test(source) ? 'task' : 'note';
    try {
      const items = await records.listItems(to, kind);
      const body = items.length
        ? items.slice(0, 3).map((item) => `${item._id}: ${item.text}`).join('\n')
        : `You don’t have any open ${kind}s saved.`;
      await safeSend(to, body);
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'records.list_items_failed');
      await recordDatabaseUnavailable(to);
    }
    return true;
  }

  const doneMatch = source.match(/^(?:mark|complete|finish)\s+(?:task\s+)?([A-Z0-9][A-Z0-9-]{2,})\s+(?:done|complete|completed)$/i);
  if (doneMatch) {
    try {
      const tasks = await records.listItems(to, 'task', 10);
      if (!tasks.some((task) => task._id === doneMatch[1])) {
        await safeSend(to, 'I couldn’t find an open task with that reference.');
        return true;
      }
      await sessions.set(to, { step: 'task_done_confirm', data: { id: doneMatch[1] } });
      await safeButtons(to, `Mark task ${doneMatch[1]} complete?`, [
        { id: 'confirm', title: 'Confirm' },
        { id: 'cancel', title: 'Keep open' },
      ]);
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'records.complete_task_failed');
      await recordDatabaseUnavailable(to);
    }
    return true;
  }

  const deleteItemMatch = source.match(/^(?:delete|remove)\s+(?:my\s+)?(?:note|task)\s+([A-Z0-9][A-Z0-9-]{2,})$/i);
  if (!deleteItemMatch && /^(?:delete|remove)\s+(?:my\s+)?(?:note|task)$/i.test(source)) {
    await safeSend(to, 'What is the note or task reference?');
    return true;
  }
  if (deleteItemMatch) {
    try {
      const item = await records.findItem(to, deleteItemMatch[1]);
      if (!item) {
        await safeSend(to, 'I couldn’t find a saved note or task with that reference.');
        return true;
      }
      await sessions.set(to, { step: 'delete_item_confirm', data: { id: item._id, kind: item.kind } });
      await safeButtons(to, `Delete this ${item.kind}: “${item.text}”? This can’t be undone.`, [
        { id: 'confirm', title: 'Delete' },
        { id: 'cancel', title: 'Keep it' },
      ]);
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'records.delete_item_prepare_failed');
      await recordDatabaseUnavailable(to);
    }
    return true;
  }

  if (/^(?:remember|save)(?: that)?\s+(?:my preference is\s+|i prefer\s+)([\s\S]+)$/i.test(source)) {
    const preferenceMatch = source.match(/^(?:remember|save)(?: that)?\s+(?:my preference is\s+|i prefer\s+)([\s\S]+)$/i);
    try {
      await records.savePreference(to, preferenceMatch[1]);
      await safeSend(to, 'Got it—I’ve saved that preference.');
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'records.save_preference_failed');
      await recordDatabaseUnavailable(to);
    }
    return true;
  }

  if (/\b(my preferences|what do i prefer|what are my preferences)\b|meri pasand|mujhe kya pasand hai|मेरी पसंद|मुझे क्या पसंद है/i.test(source)) {
    try {
      const preferences = await records.getPreferences(to);
      await safeSend(to, preferences.length ? preferences.slice(0, 3).join('\n') : 'I don’t have any saved preferences for you.');
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'records.read_preferences_failed');
      await recordDatabaseUnavailable(to);
    }
    return true;
  }

  if (/\b(previous chat|past chat|our last chat|what did i ask|what have we discussed|conversation history)\b|pichli chat|pichli baat|humne kya baat|maine kya pucha|पिछली बातचीत|पिछली बात|मैंने क्या पूछा|हमने क्या चर्चा की/i.test(source)) {
    try {
      const rows = await records.recentConversation(to, 6);
      const currentMessage = redactSensitiveText(source).trim().slice(0, 900);
      const previousRows = rows[0]?.role === 'user' && rows[0].text === currentMessage ? rows.slice(1) : rows;
      const body = previousRows.length
        ? previousRows.slice(0, 3).reverse().map((row) => `${row.role === 'user' ? 'You' : 'Me'}: ${row.text}`).join('\n')
        : 'I don’t have any past chat records for you.';
      await safeSend(to, body);
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'records.read_conversation_failed');
      await recordDatabaseUnavailable(to);
    }
    return true;
  }

  const orderMentioned = /\b(order|orders|track|tracking|pedido|orden)\b|ऑर्डर/i.test(source);
  if (orderMentioned && (/\b(status|track|tracking|where|update|check|find|look|kahan|kahaan|kaha)\b|स्थिति|कहाँ/i.test(source) || /\b(?:order|pedido|orden)\s+[A-Z0-9][A-Z0-9-]{2,}/i.test(source))) {
    const idMatch = source.match(/\b(?:orders?|pedido|orden)\s*(?:status|id|number)?\s*(?:for\s+)?[:#-]?\s*([A-Z0-9][A-Z0-9-]{2,})/i);
    const orderId = idMatch && !/^(please|check|status|for|my|order|orders)$/i.test(idMatch[1]) ? idMatch[1] : '';
    if (!orderId) {
      await safeSend(to, 'What’s your order ID?');
      return true;
    }
    try {
      const order = await records.findOrder(to, orderId);
      await safeSend(to, order
        ? `Order ${order.order_id || order._id}: ${order.status || 'Status not provided in the record.'}`
        : 'I couldn’t find an order matching that ID for your number.');
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'records.order_lookup_failed');
      await recordDatabaseUnavailable(to);
    }
    return true;
  }

  const cancelBookingMatch = source.match(/\b(?:cancel|cancelar)\s+(?:my\s+)?(?:booking|reserva)(?:\s+(?:id|number|reference))?\s*[:#-]?\s*([A-Z0-9][A-Z0-9-]{2,})/i);
  const cancelBookingId = cancelBookingMatch && !/^(please|my|booking|reserva)$/i.test(cancelBookingMatch[1]) ? cancelBookingMatch[1] : '';
  if (!cancelBookingId && /\b(?:cancel|cancelar)\s+(?:my\s+)?(?:booking|reserva)\b/i.test(source)) {
    await safeSend(to, 'What is your booking reference?');
    return true;
  }
  if (cancelBookingId) {
    try {
      const booking = await records.findBooking(to, cancelBookingId);
      if (!booking) {
        await safeSend(to, 'I couldn’t find a booking matching that ID for your number.');
        return true;
      }
      if (booking.status === 'cancelled') {
        await safeSend(to, 'That booking is already marked cancelled.');
        return true;
      }
      await sessions.set(to, { step: 'booking_cancel_confirm', data: { id: booking._id } });
      await safeButtons(to, `Cancel booking ${booking._id}? Please confirm; this will update its saved status.`, [
        { id: 'confirm', title: 'Confirm cancel' },
        { id: 'cancel', title: 'Keep booking' },
      ]);
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'records.booking_cancel_prepare_failed');
      await recordDatabaseUnavailable(to);
    }
    return true;
  }

  if (/\b(booking|appointment|reserva|cita)\b/i.test(source) && /\b(status|confirmed|confirmation|reference|lookup|check|where|show|kya|pata)\b|स्थिति|पुष्टि/i.test(source)) {
    const idMatch = source.match(/\b(?:booking|appointment|reserva|cita)\s*(?:status|id|reference|number)?\s*(?:for\s+)?[:#-]?\s*([A-Z0-9][A-Z0-9-]{2,})/i);
    const bookingId = idMatch && !/^(please|check|status|for|my|booking|appointment)$/i.test(idMatch[1]) ? idMatch[1] : '';
    if (!bookingId) {
      await safeSend(to, 'What’s your booking reference?');
      return true;
    }
    try {
      const booking = await records.findBooking(to, bookingId);
      await safeSend(to, booking
        ? `Booking ${booking._id}: ${booking.status || 'Status not provided in the record.'}`
        : 'I couldn’t find a booking matching that reference for your number.');
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'records.booking_lookup_failed');
      await recordDatabaseUnavailable(to);
    }
    return true;
  }

  return false;
}

function parseExpenseAmount(text) {
  const match = String(text || '').match(/(₹|€|£|\$|rs\.?|inr|usd|eur|gbp)?\s*(\d[\d,]*(?:\.\d{1,2})?)(?:\s*(INR|USD|EUR|GBP))?/i);
  if (!match) return null;
  const amount = Number(match[2].replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const currencyText = `${match[1] || ''} ${match[3] || ''}`.trim().toLowerCase();
  const currencies = { '₹': 'INR', 'rs': 'INR', 'rs.': 'INR', inr: 'INR', '$': 'USD', usd: 'USD', '€': 'EUR', eur: 'EUR', '£': 'GBP', gbp: 'GBP' };
  return { amount: Math.round(amount * 100) / 100, currency: currencies[currencyText] || null };
}

function formatExpenseAmount(amount, currency) {
  const formatted = Number.isInteger(Number(amount)) ? String(Number(amount)) : Number(amount).toFixed(2);
  return currency ? `${currency} ${formatted}` : formatted;
}

function expenseDescription(text) {
  const match = String(text || '').match(/\b(?:on|for|at)\s+([\s\S]+)$/i);
  return match ? match[1].replace(/[.!?]+$/, '').trim().slice(0, 300) : '';
}

function reminderDateHint(text) {
  const match = String(text || '').match(/\b(?:today|tomorrow|on\s+\d{4}-\d{1,2}-\d{1,2}|on\s+\d{1,2}[/-]\d{1,2}[/-]\d{4}|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i);
  return match ? match[0] : '';
}

async function saveOwnerExpense(to, expense) {
  try {
    const saved = await records.createExpense({ ownerPhone: to, ...expense });
    await safeSend(to, `Logged ${formatExpenseAmount(saved.amount, saved.currency)} for ${saved.description}. Reference: ${saved._id}`);
  } catch (err) {
    logger.warn({ err: err.name, code: err.code }, 'admin.expense_save_failed');
    await safeSend(to, 'I could not save that expense. Please check the amount and try again.');
  }
}

async function saveOwnerReminder(to, text, dueAt) {
  try {
    const reminder = await records.createReminder({ ownerPhone: to, text, dueAt });
    const dueLabel = new Intl.DateTimeFormat('en-IN', {
      timeZone: config.businessTz,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(reminder.due_at);
    await safeSend(to, `Reminder set for ${dueLabel}: ${reminder.text}. Reference: ${reminder._id}`);
  } catch (err) {
    logger.warn({ err: err.name, code: err.code }, 'admin.reminder_save_failed');
    await safeSend(to, 'I could not save that reminder. Please provide a future date and time.');
  }
}

async function sendOwnerExpenseSummary(to) {
  try {
    const expenses = await records.listExpenses(to, 4);
    if (!expenses.length) return safeSend(to, 'No expenses are saved yet.');
    const currencies = new Set(expenses.map((expense) => expense.currency || 'unspecified'));
    const total = [...currencies].length === 1
      ? `Total of listed records: ${formatExpenseAmount(expenses.reduce((sum, expense) => sum + expense.amount, 0), expenses[0].currency)}`
      : 'Total of listed records: amounts use mixed or unspecified currencies.';
    const lines = expenses.slice(0, 3).map((expense) => (
      `${formatExpenseAmount(expense.amount, expense.currency)} — ${expense.description}`
    ));
    return safeSend(to, [`Recent expenses (up to 4): ${expenses.length}`, ...lines, total].join('\n'));
  } catch (err) {
    logger.warn({ err: err.name, code: err.code }, 'admin.expense_list_failed');
    return safeSend(to, 'I could not read saved expenses right now. Please try again later.');
  }
}

async function sendOwnerPendingSummary(to) {
  try {
    const [tasks, reminders, unanswered, pendingMessages] = await Promise.all([
      records.listItems(to, 'task', 5),
      records.listReminders(to, 5),
      knowledge.listUnanswered(5),
      messages.listPending(5),
    ]);
    const short = (value, limit) => redactSensitiveText(value || '').replace(/\s+/g, ' ').slice(0, limit);
    const summarize = (items, format) => items.length
      ? items.slice(0, 2).map(format).join('; ')
      : 'none';
    const unansweredSummary = unanswered.length
      ? `${unanswered.length}${unanswered[0].masked_phone ? ` — ${unanswered[0].masked_phone}` : ''}${unanswered[0].message_text ? `: ${short(unanswered[0].message_text, 70)}` : ''}`
      : 'none';
    const messageSummary = pendingMessages.length
      ? `${pendingMessages.length}${pendingMessages[0].id ? ` — ${pendingMessages[0].id}` : ''}${pendingMessages[0].message ? `: ${short(pendingMessages[0].message, 70)}` : ''}`
      : 'none';
    const reply = [
      `Open tasks: ${summarize(tasks, (task) => `${task._id} ${short(task.text, 70)}`)}`,
      `Reminders: ${summarize(reminders, (reminder) => `${reminder._id} ${short(reminder.text, 70)}`)}`,
      `Unanswered chats: ${unansweredSummary}`,
      `New messages: ${messageSummary}`,
    ].join('\n');
    return safeSend(to, reply);
  } catch (err) {
    logger.warn({ err: err.name, code: err.code }, 'admin.pending_summary_failed');
    return safeSend(to, 'I could not read pending items right now. Please try again later.');
  }
}

async function handleAdminRequest(to, text) {
  const source = redactSensitiveText(text).trim();
  if (/^how much did i spend this month\??$/i.test(source)) {
    await safeSend(to, 'I can list your recent saved expenses with /expenses, but a month-to-date total is not available yet.');
    return true;
  }
  if (/^(?:\/pending|\/summary|pending|summari[sz]e(?: my)? pending(?: items)?|what(?:'s| is) pending|any unanswered chats|unanswered chats)$/i.test(source)) {
    await sendOwnerPendingSummary(to);
    return true;
  }
  if (/^(?:\/expenses|expenses|show expenses|list expenses|my expenses|expense summary|how much did i spend(?: this month)?)\b/i.test(source)) {
    await sendOwnerExpenseSummary(to);
    return true;
  }
  if (/^(?:\/reminders|show reminders|list reminders|my reminders)$/i.test(source)) {
    try {
      const reminders = await records.listReminders(to, 5);
      await safeSend(to, reminders.length
        ? reminders.map((reminder) => `${reminder._id}: ${reminder.text} — ${new Intl.DateTimeFormat('en-IN', { timeZone: config.businessTz, dateStyle: 'medium', timeStyle: 'short' }).format(reminder.due_at)}`).join('\n')
        : 'You have no pending reminders.');
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'admin.reminder_list_failed');
      await safeSend(to, 'I could not read reminders right now. Please try again later.');
    }
    return true;
  }

  const reminderCancel = source.match(/^(?:cancel|delete)\s+reminder\s+([A-Z0-9][A-Z0-9-]{2,})$/i);
  if (reminderCancel) {
    await sessions.set(to, { step: 'admin_reminder_cancel_confirm', data: { id: reminderCancel[1] } });
    await safeButtons(to, `Cancel reminder ${reminderCancel[1]}?`, [
      { id: 'confirm', title: 'Confirm cancel' },
      { id: 'cancel', title: 'Keep reminder' },
    ]);
    return true;
  }

  const reminderRequest = source.match(/^(?:please\s+)?remind me(?:\s+to)?\s+([\s\S]+)$/i);
  if (reminderRequest) {
    const reminderSource = reminderRequest[1].trim();
    const dueAt = parseReminderDueAt(reminderSource);
    const task = splitReminderTask(reminderSource);
    if (dueAt && task) {
      await saveOwnerReminder(to, task, dueAt);
    } else if (task) {
      await sessions.set(to, {
        step: 'admin_reminder_time',
        data: { text: task, dateHint: reminderDateHint(reminderSource) },
      });
      await safeSend(to, 'What date and time should I remind you? For example, tomorrow at 5pm.');
    } else {
      await sessions.set(to, {
        step: 'admin_reminder_task',
        data: dueAt ? { dueAt: dueAt.toISOString() } : { dateHint: reminderDateHint(reminderSource) },
      });
      await safeSend(to, 'What should I remind you about?');
    }
    return true;
  }

  if (/^(?:i\s+)?(?:spent|paid|bought|expense(?:d)?)\b/i.test(source)) {
    const amount = parseExpenseAmount(source);
    const description = expenseDescription(source);
    if (!amount) {
      await sessions.set(to, { step: 'admin_expense_amount', data: { description } });
      await safeSend(to, 'What amount should I record for that expense?');
    } else if (!description) {
      await sessions.set(to, { step: 'admin_expense_description', data: amount });
      await safeSend(to, `What was the ${formatExpenseAmount(amount.amount, amount.currency)} expense for?`);
    } else {
      await saveOwnerExpense(to, { ...amount, description, spentAt: new Date() });
    }
    return true;
  }

  if (/^(?:save|remember|add|create)(?:\s+this)?\s+(?:a\s+)?(?:note|task)\b|^(?:show|list)\s+(?:my\s+)?(?:notes|tasks)$/i.test(source)) {
    return handleRecordRequest(to, source);
  }
  return false;
}

async function handleFreeform(to, text, options = {}) {
  if (await handleRecordRequest(to, text)) return 'record_request';

  const approved = await knowledge.findApproved(text);
  if (approved?.answer) {
    await safeSend(to, approved.answer);
    return 'approved_knowledge';
  }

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
    let reply = null;
    if (mongo.isEnabled()) {
      try {
        // Phase 3 narrow delegation hook: proposal-only orchestrator, falls back on null/error.
        reply = await require('./ai-orchestrator.service').respond(to, text, options);
      } catch (err) {
        logger.warn({ err: err.name }, 'ai_orchestrator.delegation_failed');
      }
    }
    if (!reply) reply = await generateReplyLimited(text, to, options);
    if (reply) {
      const metadata = ai.getLastReplyMetadata(to);
      if (metadata?.suggestHumanHandoff) {
        return handleUrgentHandoff(to, text);
      }
      if (metadata?.needsClarification) {
        await knowledge.recordUnanswered({
          phone: to,
          text,
          category: 'AI requested clarification',
          reason: metadata.reason || 'Flagged by Gemini for owner review',
          suggestedReply: reply,
        });
      }
      const quick = quickRepliesFor(text);
      if (quick.length) {
        const r = await safeButtons(to, reply, quick, { localize: false });
        if (!r.ok) await safeSend(to, reply, { localize: false });
      } else {
        await safeSend(to, reply, { localize: false });
      }
      return 'human_reply';
    }
  }

  // Keep the fallback useful without claiming an answer when Gemini is unavailable.
  const fallback = "I’m not able to answer that confidently right now. I can still share information about the owner's work, projects, and contact details, or pass a message to them. What would you prefer?";
  const fallbackReason = !config.aiEnabled
    ? 'AI replies are disabled'
    : config.geminiApiKey
      ? 'Gemini returned no validated reply'
      : 'Gemini API key is not configured';
  logger.warn({
    from: maskPhone(to),
    aiEnabled: config.aiEnabled,
    hasGeminiKey: Boolean(config.geminiApiKey),
    model: config.geminiModel || 'gemini-3.6-flash',
    reason: fallbackReason,
  }, 'ai.reply_unavailable_fallback');
  await knowledge.recordUnanswered({
    phone: to,
    text,
    category: 'AI reply unavailable',
    reason: fallbackReason,
    suggestedReply: '',
  });
  const result = await safeSend(to, fallback);
  if (result?.ok) rememberFallbackPrompt(to);
  return 'human_fallback';
}

async function lastMessages(limit = 5) {
  try {
    return await messages.listRecent(limit);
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
    return reliableText(to,
      `📊 *Bot stats*\n${C.LINE}\n` +
      `Messages in: ${m.messagesIn}\nHandled: ${m.messagesHandled}\nSaved messages: ${m.messages}\n` +
      `Flow completed: ${m.messageFlowCompleted}\nFlow abandoned: ${m.messageFlowAbandoned}\n` +
      `Rate limited: ${m.rateLimited}\nAPI failures: ${m.apiFailures}\nDelivery issues: ${m.deliveryFailures}\n` +
      `AI replies: ${m.aiReplies || 0}\nAI failures: ${m.aiFailures || 0}\nHandoffs: ${m.handoffs || 0}\nFollow-ups sent: ${m.followupsSent || 0}\n` +
      `Uptime: ${Math.round(process.uptime())}s`);
  }
  if (cmd === '/inbox' || cmd === '/last') {
    const rows = await lastMessages(5);
    if (!rows.length) return reliableText(to, 'Inbox is empty.');
    const body = rows.map((r) => `• ${r.id} [${r.status || 'new'}] (${r.name || 'unknown'})\n  ${String(r.message || '').slice(0, 80)}`).join('\n\n');
    return reliableText(to, `📥 *Recent messages*\n${C.LINE}\n${body}`);
  }
  if (cmd === '/handled') {
    if (!arg) return reliableText(to, 'Usage: /handled <MSG-ID>');
    const ok = await messages.markHandled(arg);
    return reliableText(to, ok ? `Marked ${arg} as handled.` : `Could not find ${arg}.`);
  }
  if (cmd === '/delete') {
    if (!arg) return reliableText(to, 'Usage: /delete <MSG-ID>');
    const row = await messages.getById(arg);
    if (!row) return reliableText(to, `Could not find ${arg}.`);
    await sessions.set(to, { step: 'owner_delete_confirm', data: { id: arg } });
    return safeButtons(to, `Delete message ${arg}? This cannot be undone.`, [
      { id: 'confirm', title: 'Delete' },
      { id: 'cancel', title: 'Keep it' },
    ]);
  }
  if (cmd === '/unanswered') {
    const rows = await knowledge.listUnanswered(5);
    if (!rows.length) return reliableText(to, 'There are no unanswered questions waiting for review.');
    const body = rows.map((row) => `ID: ${row._id}\nFrom: ${row.masked_phone}\nQuestion: ${String(row.message_text || '').slice(0, 300)}\nReason: ${row.reason}`).join('\n\n');
    return reliableText(to, `📥 *Questions awaiting approval*\n${body}\n\nApprove with: /approve <ID> | <answer in the desired customer language>`);
  }
  if (cmd === '/pending' || cmd === '/summary') return sendOwnerPendingSummary(to);
  if (cmd === '/expenses') return sendOwnerExpenseSummary(to);
  if (cmd === '/tasks') return handleRecordRequest(to, 'show my tasks');
  if (cmd === '/notes') return handleRecordRequest(to, 'show my notes');
  if (cmd === '/reminders') return handleAdminRequest(to, 'show reminders');
  if (cmd === '/expense') {
    if (!arg) return reliableText(to, 'Usage: /expense <amount> on <description>');
    return handleAdminRequest(to, `Spent ${arg}`);
  }
  if (cmd === '/remind') {
    if (!arg) return reliableText(to, 'Usage: /remind <task> <date and time>');
    return handleAdminRequest(to, `Remind me to ${arg}`);
  }
  if (cmd === '/reminder') {
    const match = arg.match(/^(\S+)\s+(cancel|delete)$/i);
    if (!match) return reliableText(to, 'Usage: /reminder <ID> cancel');
    return handleAdminRequest(to, `cancel reminder ${match[1]}`);
  }
  if (cmd === '/approve') {
    const match = text.match(/^\/approve\s+(\S+)\s*\|\s*([\s\S]+)$/i);
    if (!match) return reliableText(to, 'Usage: /approve <ID> | <approved answer>');
    const [, id, answer] = match;
    try {
      await knowledge.approve(id, answer, to);
      return reliableText(to, 'Approved. This answer is now available as grounded bot knowledge.');
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'learning.approval_failed');
      return reliableText(to, 'I could not approve that answer. Check the ID and try again.');
    }
  }
  if (cmd === '/booking') {
    const match = text.match(/^\/booking\s+(\S+)\s+(confirm|cancel)$/i);
    if (!match) return reliableText(to, 'Usage: /booking <ID> confirm|cancel');
    const [, id, action] = match;
    let booking;
    try {
      booking = await records.getBookingById(id);
      if (!booking) return reliableText(to, 'Booking not found.');
      if (action.toLowerCase() === 'cancel') {
        await sessions.set(to, { step: 'owner_booking_cancel_confirm', data: { id } });
        return safeButtons(to, `Cancel booking ${id}? This will update its saved status.`, [
          { id: 'confirm', title: 'Confirm cancel' },
          { id: 'cancel', title: 'Keep booking' },
        ]);
      }
      const updated = await records.setBookingStatus(id, 'confirmed', ['pending_owner_confirmation']);
      if (!updated) return reliableText(to, 'Booking was not changed; it may already be confirmed or cancelled.');
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'records.owner_booking_update_failed');
      return reliableText(to, 'I couldn’t update that booking. Please check the reference and try again.');
    }
    try {
      await notifyBookingStatus(booking, 'confirmed');
      return reliableText(to, `Booking ${id} marked confirmed and the customer was notified.`);
    } catch (err) {
      logger.error({ err: err.name, code: err.code }, 'records.booking_notification_failed');
      return reliableText(to, `Booking ${id} is confirmed, but I couldn’t notify the customer. Please contact them directly.`);
    }
  }
  if (cmd === '/help' || cmd === '/commands') {
    return reliableText(to, 'Owner commands:\n/stats - bot metrics\n/inbox - last 5 saved messages\n/pending - summarize tasks, reminders, unanswered chats, and new messages\n/expense <amount> on <description> - log an expense\n/expenses - list recent expenses\n/remind <task> <date and time> - set a reminder\n/reminders - list reminders\n/reminder <ID> cancel - cancel a reminder (confirmation required)\n/notes and /tasks - list saved notes or open tasks\n/unanswered - review unclear questions\n/approve <ID> | <answer> - approve a saved answer\n/booking <ID> confirm|cancel - update a booking (cancel requires confirmation)\n/handled <id> - mark a message handled\n/delete <id> - request deletion (confirmation required)\n/resume <phone> - resume automated replies after handoff\n/help - this message');
  }
  if (cmd === '/resume') {
    const phone = normalizePhone(arg);
    if (!phone) return reliableText(to, 'Usage: /resume <phone number>');
    try {
      await records.clearHandoff(phone);
      resumeAutomatedReplies(phone);
      return reliableText(to, `Automated replies resumed for ${maskPhone(phone)}.`);
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'handoff.resume_failed');
      return reliableText(to, 'I could not update the handoff status. Please try again.');
    }
  }
  return null;
}

// ---------------- main entry ----------------
async function handleMessage(msg) {
  if (!msg?.from) return;

  const key = replyClaimKey(msg);
  let claim = { ok: true, token: null };
  if (key) {
    try {
      claim = await claimOnce(key, REPLY_CLAIM_TTL_MS);
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'reply_claim_check_failed');
      claim = { ok: true, token: null };
    }
    if (!claim.ok) {
      metrics.inc('duplicateMessagesSkipped');
      logEvent('duplicate_message_skipped', { from: maskPhone(msg.from), messageId: String(msg.id) });
      return;
    }
  }

  return limitByKey(msg.from, () => replyContext.run({ sent: false, message: msg, correlationId: msg?.correlation_id || msg?.correlationId || null }, async () => {
    try {
      return await handleMessageInner(msg);
    } catch (err) {
      // Release the claim only when no outbound reply was sent, so a queue retry can try again.
      const sent = Boolean(replyContext.getStore()?.sent);
      if (!sent && key && claim.token) await releaseClaim(key, claim.token);
      throw err;
    }
  }));
}

async function handleMessageInner(msg) {
  try {
    const to = msg.from;
    const input = parseInput(msg);
    input.text = redactSensitiveText(input.text);
    let t = input.text.toLowerCase();
    const owner = isOwner(to);
    const ignored = owner ? null : classifyIgnorableMessage(msg, input);

    if (isGroupMessage(msg) && config.groupMentionOnly && !isMentioned(msg)) {
      metrics.inc('groupSkips');
      logEvent('group_skipped', { from: maskPhone(to) });
      return;
    }

    logEvent('message_in', { from: maskPhone(to), type: msg.type, hasId: Boolean(input.id), owner });
    await safeMarkRead(msg.id);

    if (!owner && (localHandoffs.has(String(to)) || await records.hasActiveHandoff(to))) {
      logEvent('auto_reply_paused_for_handoff', { from: maskPhone(to) });
      return;
    }

    if (ignored) {
      await handleIgnoredMessage(to, msg, input, ignored, owner);
      return;
    }

    const recentMessages = mongo.isEnabled() ? await records.recentConversation(to, 8) : [];
    const conversationContext = recentMessages.slice().reverse()
      .map((row) => `${row.role === 'user' ? 'User' : 'Assistant'}: ${row.text}`)
      .join('\n')
      .slice(0, 2500);
    if (input.type !== 'audio') await setCurrentUserText(to, input.text);
    await followup.cancel(to);

    if (!owner && isOptOutCommand(input.rawText || input.text)) {
      try { await records.optOutContact(to, 'whatsapp_keyword'); } catch (err) { logger.warn({ err: err.name, code: err.code }, 'optout.persist_failed'); }
      await safeSend(to, 'You have been opted out of campaign messages. Reply anytime if you need help.');
      metrics.inc('messagesHandled');
      return;
    }

    const fallbackPrompt = fallbackPrompts.get(String(to));
    if (fallbackPrompt && Date.now() - fallbackPrompt.ts <= FALLBACK_PROMPT_TTL_MS && isFallbackDecline(input.text)) {
      fallbackPrompts.delete(String(to));
      await safeSend(to, 'Understood. I’ll leave it there. Message me anytime if you need help.', { localize: false });
      metrics.inc('messagesHandled');
      logEvent('fallback_declined', { from: maskPhone(to) });
      return;
    }
    fallbackPrompts.delete(String(to));

    const limited = await rateLimit(to);
    if (limited !== 'ok') {
      metrics.inc('rateLimited');
      logEvent('rate_limited', { from: maskPhone(to), reason: limited });
      if (limited === 'limit') {
        await safeSend(to, "You are sending messages a bit quickly. Please wait a moment and try again.");
        return;
      }
    }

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
      input.text = redactSensitiveText(transcript);
      t = input.text.toLowerCase();
      logEvent('audio_transcribed', { from: maskPhone(to) });
      try { await require('./event-emitter').emit('voice.note_received', { phone: String(to), transcript_length: input.text.length }, { source: 'bot', idempotencyKey: input.id ? 'voice:' + input.id : undefined }); } catch (err) { logger.warn({ err: err.name }, 'voice_event_emit_failed'); }
      if (config.ownerPhone && !owner) {
        const translation = await ai.translateToEnglish(input.text);
        const translated = translation !== input.text && ai.isEnglishReply(translation);
        const transcriptLabel = translated ? 'English translation' : 'Original-language transcript (not translated)';
        await reliableText(config.ownerPhone, `🎙️ *Voice note from +${to}*
${transcriptLabel}:
${translation.slice(0, 500)}`);
      }
    }
    if (input.type === 'image') {
      if (!config.aiEnabled || !config.geminiApiKey) {
        await safeSend(to, 'I can’t read images right now. Please type the key details you want me to check.');
        metrics.inc('messagesHandled');
        return;
      }
      const media = await wa.downloadMedia(input.mediaId);
      if (!media.ok) {
        await safeSend(to, 'I couldn’t read that image. Please resend a clear image or type the key details.');
        logEvent('image_download_failed', { from: maskPhone(to), reason: media.error || media.status });
        metrics.inc('messagesHandled');
        return;
      }
      if (owner) {
        const receipt = await ai.extractReceiptFacts(media.buffer, media.mimeType || input.mimeType);
        if (receipt?.isReceipt) {
          if (!receipt.amount || !receipt.description) {
            await safeSend(to, 'I found a receipt, but its amount or purchase description is unclear. Please send those details as text; I have not saved an expense.');
          } else {
            await sessions.set(to, {
              step: 'admin_receipt_confirm',
              data: {
                amount: receipt.amount,
                currency: receipt.currency,
                description: receipt.description,
                spentAt: receipt.spentAt ? receipt.spentAt.toISOString() : null,
              },
            });
            await safeButtons(to, `Receipt details: ${formatExpenseAmount(receipt.amount, receipt.currency)} for ${receipt.description}${receipt.spentAt ? ` on ${receipt.spentAt.toISOString().slice(0, 10)}` : ''}. Save this expense?`, [
              { id: 'confirm', title: 'Save expense' },
              { id: 'cancel', title: 'Do not save' },
            ]);
          }
          metrics.inc('messagesHandled');
          return;
        }
      }
      const imageReply = await ai.generateImageReply(media.buffer, media.mimeType || input.mimeType, input.text, to);
      if (!imageReply) {
        await safeSend(to, 'I couldn’t read the key details clearly. Please send a clearer image or type the details.');
      } else {
        await safeSend(to, imageReply, { localize: false });
      }
      metrics.inc('messagesHandled');
      return;
    }
    if (input.type === 'audio') await setCurrentUserText(to, input.text);
    const understanding = nlu.analyze(input.text);

    // Privacy: allow users to delete their stored data.
    if (/^(delete my data|delete my info|privacy)$/i.test(input.text.trim())) {
      if (/^privacy$/i.test(input.text.trim())) {
        await safeSend(to, config.privacyNotice);
      } else {
        await sessions.set(to, { step: 'delete_data_confirm', data: {} });
        await safeButtons(to, 'Delete your saved chats, notes, tasks, and preferences? This cannot be undone. Booking requests will not be cancelled.', [
          { id: 'confirm', title: 'Confirm delete' },
          { id: 'cancel', title: 'Keep my data' },
        ]);
      }
      metrics.inc('messagesHandled');
      return;
    }

    if (owner && t.startsWith('/')) {
      const handled = await handleOwnerCommand(to, input.text);
      if (handled) {
        metrics.inc('messagesHandled');
        logEvent('owner_command', { from: maskPhone(to), command: t.split(/\s+/)[0] });
        return;
      }
    }

    if (owner && await handleAdminRequest(to, input.text)) {
      metrics.inc('messagesHandled');
      logEvent('handled', { from: maskPhone(to), intent: understanding.intent });
      return;
    }

    // Defensive fallback: ignored messages normally return earlier. Never reply to the sender here.
    const mediaOnly = ['video', 'document'].includes(input.type) && !input.text;
    if (input.unsupported || mediaOnly) {
      metrics.inc('messagesHandled');
      logEvent('unsupported_message', { from: maskPhone(to), mediaType: input.mediaType || input.type, messageId: msg.id || '-' });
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

    if (!owner && (understanding.urgent || understanding.sentiment === 'negative')) {
      const outcome = await handleUrgentHandoff(to, input.text);
      metrics.inc('messagesHandled');
      logEvent('handled', { from: maskPhone(to), intent: outcome });
      return;
    }

    let intent = MENU_IDS.has(input.id) ? input.id : null;
    const session = await sessions.get(to);

    // Inside a flow, free text answers the current question; only "menu"/a menu tap breaks out.
    if (!intent && (!session || t === 'menu')) intent = keywordIntent(t, understanding);

    if (intent && session) {
      await sessions.clear(to);
      metrics.inc('messageFlowAbandoned');
      logEvent('flow_abandoned', { from: maskPhone(to), step: session.step, reason: 'menu_intent' });
    }

    if (!intent && session) {
      await continueMessageFlow(to, session, input);
      metrics.inc('messagesHandled');
      const followupText = await ai.localizeText('Just checking in. Let me know if you would like to continue.', getCurrentUserText(to));
      await followup.schedule(to, followupText);
      return;
    }

    let outcome = intent || 'freeform';
    switch (intent) {
      case 'menu':
        await sendMenu(to);
        await followup.cancel(to);
        break;
      case 'appointment':
        await startAppointmentFlow(to, input.text);
        outcome = 'appointment_request_start';
        await followup.cancel(to);
        break;
      case 'message':
        await startMessageFlow(to);
        outcome = 'message_flow_start';
        await followup.cancel(to);
        break;
      case 'about':
        await safeSend(to, C.text.about());
        break;
      case 'projects':
        await safeSend(to, C.text.projects());
        break;
      case 'contact':
        await safeSend(to, C.text.contact());
        break;
      case 'help':
        await safeSend(to, C.text.help());
        break;
      default: {
        const options = {
          away: !isWithinBusinessHours(),
          sentiment: understanding.sentiment,
          nlu: understanding,
          conversationContext,
          adminMode: owner,
        };
        outcome = await handleFreeform(to, input.text, options);
        if (outcome !== 'human_fallback' && outcome !== 'urgent_handoff') {
          const followupText = await ai.localizeText('Just checking in. Let me know if you still need help.', getCurrentUserText(to));
          await followup.schedule(to, followupText);
        }
      }
    }

    metrics.inc('messagesHandled');
    logEvent('handled', {
      from: maskPhone(to),
      intent: outcome,
      nluIntent: understanding.intent,
      nluConfidence: understanding.confidence,
    });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'bot.handle_message_failed');
    try {
      const to = msg?.from;
      if (err?.name === 'WhatsAppDeliveryError') throw err;
      if (to) {
        const fallback = await ai.localizeText(
          "Something went wrong on my side. Please try again in a moment.",
          getCurrentUserText(to),
        );
        const result = await wa.text(to, fallback);
        if (!result.ok) throw Object.assign(new Error('WhatsApp error reply delivery failed'), { name: 'WhatsAppDeliveryError', code: result.status || result.error });
        markReplySent();
      }
    } catch (sendErr) {
      logger.error({ err: sendErr.name, code: sendErr.code }, 'bot.error_reply_failed');
      throw sendErr;
    }
    throw err;
  }
}

// ---------------- leave-a-message flow ----------------
async function startMessageFlow(to) {
  await sessions.set(to, { step: 'name', data: {}, ts: Date.now() });
  await safeSend(to, "Certainly. I can pass your message along. May I have your name, please?\n_(Type cancel at any time to stop.)_");
}

async function startAppointmentFlow(to, initialRequest) {
  const initial = String(initialRequest || '').trim();
  const hasTime = /\b(?:at\s*)?(?:[01]?\d|2[0-3])(?::[0-5]\d)?\s*(?:am|pm)\b|\b(?:[01]?\d|2[0-3]):[0-5]\d\b/i.test(initial);
  const dueAt = hasTime ? parseReminderDueAt(initial) : null;
  const data = {
    requestType: 'Appointment request',
    initialRequest: initial,
    service: serviceFromRequest(initial),
    preferredDateTime: dueAt ? extractAppointmentDateTime(initial) : '',
  };
  const session = { data, ts: Date.now() };

  if (!data.preferredDateTime) {
    session.step = 'appointment_details';
    await sessions.set(to, session);
    if (hasTime && !dueAt) {
      return safeSend(to, data.service
        ? 'That time appears to have passed or is unclear. What future date and time would you prefer? The owner will confirm availability.'
        : 'That time appears to have passed or is unclear. What service is this for, and what future date and time would you prefer?');
    }
    return safeSend(to, data.service
      ? 'What future date and time would you prefer? The owner will confirm availability.'
      : 'What service or meeting is this for, and what future date and time would you prefer?');
  }

  if (!data.service) {
    session.step = 'appointment_service';
    await sessions.set(to, session);
    return safeSend(to, `I can submit a request for ${data.preferredDateTime}; the owner must confirm availability. What service or meeting is this for?`);
  }
  return beginAppointmentIdentity(to, session);
}

function appointmentFlowGuidance(text) {
  const t = nlu.normalizeText(text).toLowerCase();
  if (/\b(what|which|any|are there|do you have)\b.*\b(slot(?:s|\s+s)?|availability|available|openings?)\b/.test(t)) {
    return 'I can check the owner’s saved busy times, but I can’t see confirmed open slots. Choose a future day and time, or say “any time is fine” and I’ll ask the owner to suggest one.';
  }
  if (/^(?:date|day|which day|on which day|what day|what date)[?.! ]*$/.test(t)) {
    return 'Please choose a day and preferred time. Pick any future date—for example, tomorrow at 5pm. I’ll check busy times; the owner confirms availability.';
  }
  if (/^(?:i don.t understand(?: that)?|what do you mean)[?.! ]*$/.test(t)) {
    return 'I’m asking which day and time works for you. For example, tomorrow at 5pm. I’ll check the owner’s busy times, and the owner confirms availability.';
  }
  return null;
}

const FLEXIBLE_APPOINTMENT_TIME = 'Flexible - owner to propose a time';

function isFlexibleAppointmentRequest(text) {
  const t = nlu.normalizeText(text).toLowerCase().replace(/[.!?]+$/, '').trim();
  return /^(?:when are you free|when are you available|when you are free|when you’re free|when you're free|whenever you are free|whenever you're free|any\s*time(?:\s+(?:is fine|works))?|anytime(?:\s+(?:is fine|works))?|i am flexible|i'm flexible|whatever works|you choose|first available|next available|any day works|no preference|okay book|ok book|please book|book it|go ahead|yes|sure|okay|ok)$/i.test(t);
}

async function beginAppointmentIdentity(to, session) {
  session.step = 'name';
  await sessions.set(to, session);
  const { service, preferredDateTime } = session.data;
  const flexible = preferredDateTime === FLEXIBLE_APPOINTMENT_TIME;
  const timing = flexible ? 'at a time that works for you' : `on ${preferredDateTime}`;
  const confirmation = flexible ? 'The owner will suggest and confirm a time.' : 'The owner must confirm availability.';
  return safeSend(to, `I can submit your request for ${service} ${timing}. ${confirmation} May I have your name?`);
}

async function confirmAppointmentRequest(to, session) {
  const { service, preferredDateTime } = session.data;
  session.data.message = `Service: ${service}\nPreferred date and time: ${preferredDateTime}`;
  session.step = 'confirm';
  await sessions.set(to, session);
  const note = preferredDateTime === FLEXIBLE_APPOINTMENT_TIME
    ? 'The owner will suggest and confirm a time.'
    : 'The owner must confirm availability.';
  return followUpButtonsOrConfirm(to, `${summary(session.data)}\n\n${note} Send this request?`);
}

async function continueMessageFlow(to, s, input) {
  const text = input.text;
  const t = text.toLowerCase();
  const d = s.data;

  switch (s.step) {
    case 'admin_expense_amount': {
      if (!isOwner(to)) {
        await sessions.clear(to);
        return safeSend(to, 'That admin action is no longer available.');
      }
      const amount = parseExpenseAmount(text);
      if (!amount) return safeSend(to, 'Please send a valid positive amount, such as 250 or INR 250.');
      if (!d.description) {
        await sessions.set(to, { step: 'admin_expense_description', data: amount });
        return safeSend(to, `What was the ${formatExpenseAmount(amount.amount, amount.currency)} expense for?`);
      }
      await sessions.clear(to);
      return saveOwnerExpense(to, { ...amount, description: d.description, spentAt: new Date() });
    }

    case 'admin_expense_description':
      if (!isOwner(to)) {
        await sessions.clear(to);
        return safeSend(to, 'That admin action is no longer available.');
      }
      if (text.length < 2) return safeSend(to, 'What was the expense for?');
      await sessions.clear(to);
      return saveOwnerExpense(to, { ...d, description: text, spentAt: new Date() });

    case 'admin_reminder_time': {
      if (!isOwner(to)) {
        await sessions.clear(to);
        return safeSend(to, 'That admin action is no longer available.');
      }
      const dueAt = parseReminderDueAt(`${d.dateHint || ''} ${text}`);
      if (!dueAt) return safeSend(to, 'Please include a future date and time, such as tomorrow at 5pm.');
      await sessions.clear(to);
      return saveOwnerReminder(to, d.text, dueAt);
    }

    case 'admin_reminder_task': {
      if (!isOwner(to)) {
        await sessions.clear(to);
        return safeSend(to, 'That admin action is no longer available.');
      }
      const task = splitReminderTask(text);
      if (!task) return safeSend(to, 'What should I remind you about?');
      const dueAt = d.dueAt ? new Date(d.dueAt) : parseReminderDueAt(`${d.dateHint || ''} ${text}`);
      if (dueAt && dueAt.getTime() > Date.now()) {
        await sessions.clear(to);
        return saveOwnerReminder(to, task, dueAt);
      }
      await sessions.set(to, { step: 'admin_reminder_time', data: { text: task, dateHint: reminderDateHint(text) || d.dateHint || '' } });
      return safeSend(to, 'What date and time should I remind you? For example, tomorrow at 5pm.');
    }

    case 'admin_reminder_cancel_confirm':
      if (!isOwner(to)) {
        await sessions.clear(to);
        return safeSend(to, 'That admin action is no longer available.');
      }
      if (input.id === 'confirm' || /^(yes|y|confirm|cancel)$/i.test(text)) {
        const cancelled = await records.cancelReminder(to, d.id);
        await sessions.clear(to);
        return safeSend(to, cancelled ? `Reminder ${d.id} cancelled.` : 'That reminder is not pending, so nothing was changed.');
      }
      if (/^(no|n|keep)$/i.test(text)) await sessions.clear(to);
      return safeSend(to, 'The reminder was not changed.');

    case 'admin_receipt_confirm':
      if (!isOwner(to)) {
        await sessions.clear(to);
        return safeSend(to, 'That admin action is no longer available.');
      }
      if (input.id === 'confirm' || /^(yes|y|confirm|save)$/i.test(text)) {
        await sessions.clear(to);
        return saveOwnerExpense(to, {
          amount: d.amount,
          currency: d.currency,
          description: d.description,
          spentAt: d.spentAt ? new Date(d.spentAt) : null,
        });
      }
      if (/^(no|n|keep|cancel|do not save)$/i.test(text)) await sessions.clear(to);
      return safeSend(to, 'The receipt was not saved as an expense.');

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
      if (d.requestType === 'Appointment request') {
        if (!d.service || !d.preferredDateTime) {
          s.step = 'appointment_details';
          await sessions.set(to, s);
          return safeSend(to, !d.service
            ? 'What service or meeting is this for, and what future date and time would you prefer?'
            : 'What future date and time would you prefer? The owner will confirm availability.');
        }
        return confirmAppointmentRequest(to, s);
      }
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

    case 'appointment_details': {
      if (text.length > MAX_MESSAGE_LEN) return safeSend(to, `Please keep the service and preferred date/time under ${MAX_MESSAGE_LEN} characters.`);
      if (isFlexibleAppointmentRequest(text)) {
        d.preferredDateTime = FLEXIBLE_APPOINTMENT_TIME;
        delete d.dateHint;
        if (!d.service) {
          s.step = 'appointment_service';
          await sessions.set(to, s);
          return safeSend(to, 'Sure—I’ll ask the owner to suggest a time and confirm it. What service or meeting is this for?');
        }
        return beginAppointmentIdentity(to, s);
      }
      const guidance = appointmentFlowGuidance(text);
      if (guidance) return safeSend(to, guidance);
      d.service = d.service || serviceFromRequest(text);
      const dateHint = reminderDateHint(text);
      const dateTimeText = `${d.dateHint || ''} ${text}`.trim();
      if (!containsDateTime(dateTimeText)) {
        if (dateHint) {
          d.dateHint = dateHint;
          await sessions.set(to, s);
          return safeSend(to, `What time would work for ${dateHint.replace(/^on\s+/i, '')}? For example, 5pm. The owner will confirm availability.`);
        }
        await sessions.set(to, s);
        return safeSend(to, d.service
          ? 'I still need a future day and time, such as tomorrow at 5pm. I can’t see live slots; the owner confirms availability.'
          : 'I still need the service or meeting topic and a future day and time, such as a website meeting tomorrow at 5pm.');
      }
      const dueAt = parseReminderDueAt(dateTimeText);
      if (!dueAt) return safeSend(to, 'I could not confirm that as a future date and time. Please send a future day and time, such as tomorrow at 5pm.');
      const busy = await availability.checkBusyTime(dueAt);
      if (busy) {
        const until = busy.end ? ` until ${availability.formatLocalTime(busy.end)}` : '';
        return safeSend(to, `The owner is in ${busy.label}${until} on that day. What time after that would work for you? The owner will confirm the appointment.`);
      }
      d.preferredDateTime = extractAppointmentDateTime(dateTimeText);
      delete d.dateHint;
      d.service = d.service || serviceFromRequest(d.initialRequest);
      if (!d.service) {
        s.step = 'appointment_service';
        await sessions.set(to, s);
        return safeSend(to, 'What service or meeting topic is this request for?');
      }
      return beginAppointmentIdentity(to, s);
    }

    case 'appointment_service': {
      const guidance = appointmentFlowGuidance(text);
      if (guidance) return safeSend(to, guidance);
      if (text.length < 2) return safeSend(to, 'What service or meeting topic should I include?');
      if (text.length > MAX_MESSAGE_LEN) return safeSend(to, `Please keep the service or meeting topic under ${MAX_MESSAGE_LEN} characters.`);
      d.service = text;
      if (!d.preferredDateTime) {
        s.step = 'appointment_details';
        await sessions.set(to, s);
        return safeSend(to, 'What future date and time would you prefer? The owner will confirm availability.');
      }
      return beginAppointmentIdentity(to, s);
    }

    case 'confirm':
      if (input.id === 'confirm' || /^(yes|y|confirm|ok|okay|send)$/i.test(text)) return finalise(to, s);
      return followUpButtonsOrConfirm(to, 'Please confirm: would you like me to send this message, or cancel it?');

    case 'delete_data_confirm':
      if (input.id === 'confirm' || /^(yes|y|confirm)$/i.test(text)) {
        await records.deleteUserData(to);
        await memory.remove(to);
        ai.clearHistory(to);
        await followup.cancel(to);
        await sessions.clear(to);
        currentUserText.delete(String(to));
        localHandoffs.delete(String(to));
        await safeSend(to, 'Your saved chats, notes, tasks, and preferences have been deleted. Booking requests were not changed.', { logConversation: false });
        return;
      }
      if (/^(no|n|keep|cancel)$/i.test(text)) await sessions.clear(to);
      return safeSend(to, 'Your data has not been deleted. You can continue using the assistant.');

    case 'delete_item_confirm':
      if (input.id === 'confirm' || /^(yes|y|confirm|delete)$/i.test(text)) {
        const deleted = await records.deleteItem(to, d.id);
        await sessions.clear(to);
        return safeSend(to, deleted ? `Deleted ${d.kind} ${d.id}.` : 'That saved item was not found; nothing was deleted.');
      }
      if (/^(no|n|keep|cancel)$/i.test(text)) await sessions.clear(to);
      return safeSend(to, 'Nothing was deleted. Your saved item is unchanged.');

    case 'task_done_confirm':
      if (input.id === 'confirm' || /^(yes|y|confirm|done)$/i.test(text)) {
        const updated = await records.markTaskDone(to, d.id);
        await sessions.clear(to);
        return safeSend(to, updated ? 'Task marked complete.' : 'I couldn’t update that task; it may already be complete.');
      }
      if (/^(no|n|keep|cancel)$/i.test(text)) await sessions.clear(to);
      return safeSend(to, 'The task remains open.');

    case 'booking_cancel_confirm':
      if (input.id === 'confirm' || /^(yes|y|confirm)$/i.test(text)) {
        const cancelled = await records.cancelBooking(to, d.id);
        await sessions.clear(to);
        if (cancelled && config.ownerPhone && !isOwner(to)) {
          try {
            await reliableText(config.ownerPhone, `Booking ${d.id} was cancelled by the customer +${to}.`);
          } catch (err) {
            logger.error({ err: err.name, code: err.code }, 'records.booking_owner_notification_failed');
          }
        }
        return safeSend(to, cancelled
          ? `Booking ${d.id} is marked cancelled.`
          : 'I couldn’t update that booking; please check its current status.');
      }
      if (/^(no|n|keep|cancel)$/i.test(text)) await sessions.clear(to);
      return safeSend(to, 'The booking was not changed.');

    case 'owner_delete_confirm':
      if (!isOwner(to)) {
        await sessions.clear(to);
        return safeSend(to, 'That confirmation is no longer available.');
      }
      if (input.id === 'confirm' || /^(yes|y|confirm|delete)$/i.test(text)) {
        const deleted = await messages.deleteById(d.id);
        await sessions.clear(to);
        return safeSend(to, deleted ? `Deleted message ${d.id}.` : `Could not find message ${d.id}; nothing was deleted.`);
      }
      if (/^(no|n|keep|cancel)$/i.test(text)) await sessions.clear(to);
      return safeSend(to, 'The message was not deleted.');

    case 'owner_booking_cancel_confirm':
      if (!isOwner(to)) {
        await sessions.clear(to);
        return safeSend(to, 'That confirmation is no longer available.');
      }
      if (input.id === 'confirm' || /^(yes|y|confirm|cancel)$/i.test(text)) {
        const booking = await records.getBookingById(d.id);
        const updated = await records.setBookingStatus(d.id, 'cancelled', ['pending_owner_confirmation', 'confirmed']);
        await sessions.clear(to);
        if (!updated) return safeSend(to, 'Booking status was not updated; it may already be cancelled.');
        try {
          await notifyBookingStatus(booking, 'cancelled');
          return safeSend(to, `Booking ${d.id} marked cancelled and the customer was notified.`);
        } catch (err) {
          logger.error({ err: err.name, code: err.code }, 'records.booking_notification_failed');
          return safeSend(to, `Booking ${d.id} is cancelled, but I couldn’t notify the customer.`);
        }
      }
      if (/^(no|n|keep)$/i.test(text)) await sessions.clear(to);
      return safeSend(to, 'The booking was not changed.');

    default:
      await sessions.clear(to);
      metrics.inc('messageFlowAbandoned');
      return safeSend(to, "Let's start over. How may I assist you?");
  }
}

async function followUpButtonsOrConfirm(to, body) {
  const result = await safeButtons(to, body, [
    { id: 'confirm', title: 'Send message' },
    { id: 'cancel', title: 'Cancel' },
  ]);
  if (!result.ok) {
    const conciseBody = String(body || '').replace(/\s+/g, ' ').slice(0, 450);
    await safeSend(to, `${conciseBody}\nReply with *yes* to send, or *cancel* to stop.`);
  }
  return result;
}

function summary(d) {
  const contactLine = d.contact ? `\n📇 Contact: ${d.contact}` : '';
  const requestLine = d.requestType
    ? `📌 ${d.requestType}${d.bookingId ? ` (${d.bookingId})` : ''} — owner confirmation required`
    : '📌 Message for the owner';
  return `${requestLine}\n👤 ${d.name}${contactLine}\n💬 ${String(d.message || '').replace(/\s+/g, ' ').slice(0, 600)}`;
}

async function finalise(to, s) {
  const d = s.data;
  const id = d.submissionId || `MSG-${randomBytes(4).toString('hex').toUpperCase()}`;
  if (!d.submissionId || (d.requestType && mongo.isEnabled() && !d.bookingId)) {
    d.submissionId = id;
    if (d.requestType && mongo.isEnabled()) d.bookingId = `BKG-${randomBytes(4).toString('hex').toUpperCase()}`;
    await sessions.set(to, { step: 'confirm', data: d });
  }

  if (d.requestType && mongo.isEnabled()) {
    await records.createBookingRequest({
      id: d.bookingId,
      phone: to,
      name: d.name,
      contact: d.contact || '',
      service: d.service,
      preferredDateTime: d.preferredDateTime,
    });
  }

  const saved = await messages.saveMessage({
    id,
    phone: to,
    name: d.name,
    contact: d.contact || '',
    message: d.message,
    createdAt: new Date().toISOString(),
  });

  if (!saved && mongo.isEnabled()) throw new Error('MongoDB did not persist the message submission');
  await sessions.clear(to);
  const warn = saved ? '' : '\n\n_(There was an issue saving this message on my side, but it may still have been delivered.)_';
  const confirmation = d.requestType
    ? `${d.preferredDateTime === FLEXIBLE_APPOINTMENT_TIME
      ? 'Your flexible appointment request was sent to the owner. They will suggest and confirm a time.'
      : 'Your appointment request was sent to the owner. It is not booked until they confirm.'}${d.bookingId ? ` Reference: ${d.bookingId}.` : ''}`
    : `Your message was received. Reference: ${id}.`;
  await safeSend(to, `${confirmation}${warn}`);

  if (config.ownerPhone && !isOwner(to)) {
    await reliableText(config.ownerPhone, `🔔 *New message ${id}*\n📱 +${to}\n\n${summary(d)}`);
  }

  metrics.inc('messageFlowCompleted');
  logEvent('message_saved', { from: maskPhone(to), id, saved: Boolean(saved) });
}

function setRateLimitEnabled(v) { rateLimitEnabled = Boolean(v); rate.clear(); }
function clearRateLimits() { rate.clear(); }

module.exports = {
  handleMessage, parseInput, keywordIntent, notifyBookingStatus, resumeAutomatedReplies,
  _test: {
    rateLimit, summary, lastMessages, setRateLimitEnabled, clearRateLimits,
    clearLocalState: () => { localHandoffs.clear(); currentUserText.clear(); fallbackPrompts.clear(); },
    clearReplyClaims: () => replyClaims.clear(),
    containsDateTime, serviceFromRequest, parseReminderDueAt, appointmentFlowGuidance,
    classifyIgnorableMessage,
  },
};
