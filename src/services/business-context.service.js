/**
 * Single permission-filtered context assembler (Phase 3 — AI Intelligence).
 * Whitelisted reads only; bounded and redacted prompt context with short-lived cache.
 * Customer audience never sees other customers, owner notes, settings, or internal analytics.
 */
const mongo = require('./mongo');
const memoryManager = require('./memory-manager.service');
const { redactSensitiveText } = require('../utils/privacy');
const { maskPhone } = require('../utils/format');

const CACHE_TTL_MS = 30 * 1000;
const DEFAULT_MAX_CHARS = 5000;
const SECTION_MAX_CHARS = 1200;
const OWNER_PERMISSIONS = [
  'read:customer', 'read:business', 'read:knowledge',
  'write:note', 'write:followup', 'owner:approval', 'owner:analytics',
];
const CUSTOMER_PERMISSIONS = ['read:own', 'read:knowledge'];

const cache = new Map();

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

function clean(value, max = 200) {
  return redactSensitiveText(String(value ?? '')).trim().slice(0, max);
}

function compact(value, max = SECTION_MAX_CHARS) {
  const text = typeof value === 'string' ? value : JSON.stringify(value || {});
  return clean(text, max);
}

function pruneCache() {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.at > CACHE_TTL_MS) cache.delete(key);
  }
  if (cache.size > 500) {
    for (const oldest of [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, cache.size - 500)) {
      cache.delete(oldest[0]);
    }
  }
}

async function queryRows(name, filter, sort = { created_at: -1 }, limit = 10) {
  try {
    const collection = await mongo.collection(name);
    if (typeof collection?.find !== 'function') return [];
    return await collection.find(filter).sort(sort).limit(limit).toArray();
  } catch {
    return [];
  }
}

async function queryOne(name, filter) {
  try {
    const collection = await mongo.collection(name);
    if (typeof collection?.findOne !== 'function') return null;
    return await collection.findOne(filter);
  } catch {
    return null;
  }
}

function stripPhoneFields(row) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  delete out.phone;
  delete out.customer_phone;
  delete out.owner_phone;
  delete out._id;
  return out;
}

async function buildContext({ phone, audience = 'owner', purpose = 'general', maxChars = DEFAULT_MAX_CHARS, useCache = true } = {}) {
  requireMongo();
  const isOwner = audience === 'owner';
  const normalized = normalizePhone(phone);
  if (!isOwner && !normalized) {
    const err = new Error('CUSTOMER_PHONE_REQUIRED');
    err.status = 400;
    throw err;
  }
  const cap = Math.min(12000, Math.max(400, Number(maxChars) || DEFAULT_MAX_CHARS));
  pruneCache();
  const cacheKey = `${isOwner ? 'owner' : 'customer'}:${normalized || 'global'}:${clean(purpose, 40)}:${cap}`;
  if (useCache && cache.has(cacheKey)) {
    return { ...cache.get(cacheKey).value, cached: true };
  }

  const permissions = isOwner ? OWNER_PERMISSIONS : CUSTOMER_PERMISSIONS;
  const sections = {};

  if (normalized) {
    const [customer, contact, preferences, consent] = await Promise.all([
      queryOne('customers', { _id: normalized }),
      queryOne('whatsapp_contacts', { _id: normalized }),
      queryOne('user_preferences', { _id: normalized }),
      queryRows('consent_records', { phone: normalized }, { created_at: -1 }, 3),
    ]);
    const profile = {
      masked_phone: maskPhone(normalized),
      name: clean(customer?.name || contact?.name || '', 80),
      status: clean(customer?.status || 'lead', 40),
      tags: Array.isArray(customer?.tags) ? customer.tags.slice(0, 10).map((tag) => clean(tag, 30)) : [],
      opted_in: customer?.opted_in === true || contact?.opted_in === true,
    };
    if (isOwner) {
      profile.preferences = Array.isArray(preferences?.preferences) ? preferences.preferences.slice(0, 10).map((p) => clean(p, 120)) : [];
      profile.consent = consent.map((row) => ({ action: clean(row.action, 40), at: row.created_at || row.timestamp || null }));
    }
    sections.customer = compact(profile, isOwner ? SECTION_MAX_CHARS : 350);
  }

  if (normalized) {
    const [bookings, orders, conversation, notes] = await Promise.all([
      queryRows('bookings', { phone: normalized }, { created_at: -1 }, isOwner ? 6 : 4),
      isOwner ? queryRows('orders', { $or: [{ phone: normalized }, { customer_phone: normalized }] }, { created_at: -1 }, 5) : Promise.resolve([]),
      queryRows('conversation_messages', { phone: normalized }, { created_at: -1 }, isOwner ? 8 : 5),
      isOwner ? queryRows('customer_notes', { phone: normalized }, { created_at: -1 }, 4) : Promise.resolve([]),
    ]);
    sections.bookings = compact(bookings.map(stripPhoneFields), isOwner ? SECTION_MAX_CHARS : 600);
    if (isOwner) {
      sections.orders = compact(orders.map(stripPhoneFields), 700);
      sections.customer_notes = compact(notes.map((row) => clean(row.text, 300)), 700);
    }
    sections.conversation = compact(conversation.map((row) => ({
      role: clean(row.role, 20),
      text: clean(row.text || row.body, 260),
    })), isOwner ? SECTION_MAX_CHARS : 600);
  }

  if (isOwner) {
    const [settings, expenses, handoffs] = await Promise.all([
      queryOne('system_settings', { _id: 'global' }),
      queryRows('admin_expenses', {}, { created_at: -1 }, 5),
      queryRows('human_handoffs', { status: 'open' }, { updated_at: -1 }, 5),
    ]);
    sections.owner_preferences = compact(settings ? stripPhoneFields(settings) : {}, 700);
    sections.business_snapshot = compact({ recent_expenses: expenses.length, open_handoffs: handoffs.length }, 300);
  }

  let memoryText = '';
  try {
    memoryText = await memoryManager.summarize({ phone: normalized, audience, maxChars: isOwner ? 900 : 500 });
  } catch {
    memoryText = '';
  }
  sections.memory = clean(memoryText, isOwner ? 900 : 500);

  const parts = [];
  let total = 0;
  let truncated = false;
  for (const [name, content] of Object.entries(sections)) {
    if (!content || content === '{}' || content === '[]') continue;
    const block = `[${name}]\n${content}`;
    if (total + block.length > cap) { truncated = true; break; }
    parts.push(block);
    total += block.length + 2;
  }

  const value = {
    audience,
    phone: normalized || null,
    masked_phone: normalized ? maskPhone(normalized) : null,
    purpose: clean(purpose, 40),
    permissions,
    sections,
    text: parts.join('\n\n'),
    truncated,
    generated_at: new Date(),
  };
  if (useCache) {
    cache.set(cacheKey, { at: Date.now(), value });
    pruneCache();
  }
  return { ...value, cached: false };
}

function clearCache() {
  cache.clear();
}

module.exports = { buildContext, clearCache, OWNER_PERMISSIONS, CUSTOMER_PERMISSIONS, _test: { cache } };
