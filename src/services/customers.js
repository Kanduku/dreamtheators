/**
 * Canonical customer entity + Customer 360 projection (Phase 1 — Data Foundation).
 * `whatsapp_contacts` remains the authoritative source for marketing consent;
 * `customers` is the deduplicated business identity keyed by normalized phone.
 */
const { randomBytes } = require('crypto');
const mongo = require('./mongo');
const activities = require('./activities');
const { redactSensitiveText } = require('../utils/privacy');
const { maskPhone } = require('../utils/format');

const CUSTOMER_STATUSES = new Set(['lead', 'active', 'vip', 'inactive']);

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

function cleanText(value, max = 80) {
  return redactSensitiveText(value).trim().slice(0, max);
}

function normalizeTags(tags) {
  const values = Array.isArray(tags) ? tags : String(tags || '').split(',');
  return [...new Set(values.map((tag) => String(tag || '').trim().toLowerCase()).filter(Boolean))].slice(0, 10);
}

function clampLimit(value, fallback = 50, max = 200) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.floor(n)) : fallback;
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function recordConsentEvent(phone, { optedIn = false, source = 'unknown', reason = '' } = {}) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error('Invalid phone');
  const record = {
    _id: `CON-${randomBytes(6).toString('hex').toUpperCase()}`,
    phone: normalized,
    opted_in: Boolean(optedIn),
    source: cleanText(source, 80) || 'unknown',
    reason: cleanText(reason, 200),
    created_at: new Date(),
  };
  await (await mongo.collection('consent_records')).insertOne(record);
  return record;
}

async function getConsentHistory(phone, limit = 50) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error('Invalid phone');
  return (await mongo.collection('consent_records'))
    .find({ phone: normalized })
    .sort({ created_at: -1 })
    .limit(clampLimit(limit))
    .toArray();
}

async function upsertCustomer({
  phone,
  name = '',
  tags = [],
  optedIn = undefined,
  consentSource = '',
  status = undefined,
  lastSeenAt = null,
  contact = undefined,
  source = 'owner_dashboard',
}) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error('Invalid phone');
  const now = new Date();
  const customerCollection = await mongo.collection('customers');
  const existing = await customerCollection.findOne({ _id: normalized, phone: normalized });
  const cleanTags = normalizeTags([...(existing?.tags || []), ...normalizeTags(tags)]);
  const cleanName = cleanText(name, 80) || existing?.name || '';
  const safeStatus = CUSTOMER_STATUSES.has(status) ? status : (existing?.status || 'lead');
  const resolvedOptIn = optedIn === undefined ? Boolean(existing?.opted_in) : Boolean(optedIn);
  const consentChanged = !existing || Boolean(existing.opted_in) !== resolvedOptIn;
  const seenAt = lastSeenAt instanceof Date && Number.isFinite(lastSeenAt.getTime())
    ? lastSeenAt
    : (existing?.last_seen_at || null);

  const update = {
    $set: {
      _id: normalized,
      phone: normalized,
      name: cleanName,
      tags: cleanTags,
      status: safeStatus,
      opted_in: resolvedOptIn,
      last_seen_at: seenAt,
      source: cleanText(source, 80) || existing?.source || 'owner_dashboard',
      updated_at: now,
      ...(contact !== undefined ? { contact: String(contact).trim().slice(0, 20) } : {}),
      ...(optedIn === true ? { consent_at: now, consent_source: cleanText(consentSource, 80) || 'owner_dashboard', opted_out_at: null } : {}),
      ...(optedIn === false ? { opted_out_at: now, opt_out_source: cleanText(consentSource, 80) || 'owner_dashboard' } : {}),
    },
    $setOnInsert: { created_at: now, first_seen_at: now },
  };
  await customerCollection.updateOne({ _id: normalized }, update, { upsert: true });
  const saved = await customerCollection.findOne({ _id: normalized });

  if (consentChanged && resolvedOptIn) {
    try {
      await recordConsentEvent(normalized, { optedIn: true, source: consentSource || source });
      await activities.logActivity({
        phone: normalized,
        type: 'consent_granted',
        summary: 'Marketing consent granted',
        source: 'customers',
        refId: normalized,
        actor: source,
        createdAt: now,
      });
    } catch { /* consent history is best-effort for derived projections */ }
  } else if (consentChanged && !resolvedOptIn && existing) {
    try {
      await recordConsentEvent(normalized, { optedIn: false, source: consentSource || source });
      await activities.logActivity({
        phone: normalized,
        type: 'consent_revoked',
        summary: 'Marketing consent revoked',
        source: 'customers',
        refId: normalized,
        actor: source,
        createdAt: now,
      });
    } catch { /* consent history is best-effort for derived projections */ }
  }
  return saved;
}

async function syncFromContact(contact) {
  if (!contact) return null;
  const phone = normalizePhone(contact.phone || contact._id);
  if (!phone) return null;
  const customer = await upsertCustomer({
    phone,
    name: contact.name || '',
    tags: contact.tags || [],
    optedIn: contact.opted_in === true,
    consentSource: contact.consent_source || (contact.opted_in === true ? 'whatsapp_contacts_sync' : 'opt_out_sync'),
    contact: contact.contact,
    source: 'whatsapp_contacts_sync',
    lastSeenAt: contact.updated_at || null,
  });
  const consentPatch = {
    consent_at: contact.consent_at || null,
    opted_out_at: contact.opted_out_at || null,
    opt_out_source: contact.opt_out_source || null,
  };
  await (await mongo.collection('customers')).updateOne({ _id: phone }, { $set: consentPatch });
  return { ...customer, ...consentPatch };
}

async function getCustomer(phone) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) return null;
  return (await mongo.collection('customers')).findOne({ _id: normalized });
}

async function listCustomers({ search = '', tag = '', status = '', optedInOnly = false, limit = 50 } = {}) {
  requireMongo();
  const filter = {};
  if (tag) filter.tags = String(tag).trim().toLowerCase();
  if (status && CUSTOMER_STATUSES.has(status)) filter.status = status;
  if (optedInOnly === true || optedInOnly === 'true') filter.opted_in = true;
  if (search) {
    const needle = String(search).trim();
    const regex = new RegExp(escapeRegex(needle), 'i');
    filter.$or = [{ name: regex }, { phone: regex }, { tags: regex }];
  }
  return (await mongo.collection('customers'))
    .find(filter)
    .sort({ updated_at: -1 })
    .limit(clampLimit(limit))
    .toArray();
}

async function updateCustomer(phone, patch = {}) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error('Invalid phone');
  const changes = {};
  if (patch.name !== undefined) changes.name = cleanText(patch.name, 80);
  if (patch.status !== undefined) {
    if (!CUSTOMER_STATUSES.has(String(patch.status))) throw new Error('Invalid customer status');
    changes.status = String(patch.status);
  }
  if (patch.tags !== undefined) changes.tags = normalizeTags(patch.tags);
  if (!Object.keys(changes).length) throw new Error('No valid customer fields to update');
  changes.updated_at = new Date();
  const result = await (await mongo.collection('customers')).updateOne(
    { _id: normalized },
    { $set: changes },
  );
  if (!result.matchedCount) return null;
  const saved = await getCustomer(normalized);
  await activities.logActivity({
    phone: normalized,
    type: 'customer_updated',
    summary: `Customer updated: ${Object.keys(changes).filter((k) => k !== 'updated_at').join(', ')}`,
    source: 'customers',
    refId: normalized,
    actor: 'owner_dashboard',
  }).catch(() => {});
  return saved;
}

async function addCustomerNote(phone, text, { actor = 'owner_dashboard' } = {}) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error('Invalid phone');
  const content = cleanText(text, 900);
  if (!content) throw new Error('Note text is required');
  const now = new Date();
  const record = {
    _id: `CNOTE-${randomBytes(6).toString('hex').toUpperCase()}`,
    phone: normalized,
    text: content,
    actor: cleanText(actor, 80) || 'owner_dashboard',
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('customer_notes')).insertOne(record);
  await activities.logActivity({
    phone: normalized,
    type: 'note_added',
    summary: content.slice(0, 180),
    source: 'customer_notes',
    refId: record._id,
    actor: record.actor,
    createdAt: now,
  }).catch(() => {});
  return record;
}

async function listCustomerNotes(phone, limit = 50) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error('Invalid phone');
  return (await mongo.collection('customer_notes'))
    .find({ phone: normalized })
    .sort({ created_at: -1 })
    .limit(clampLimit(limit))
    .toArray();
}

async function deleteCustomerNote(phone, id) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error('Invalid phone');
  const result = await (await mongo.collection('customer_notes')).deleteOne({ _id: String(id), phone: normalized });
  return result.deletedCount > 0;
}

async function touchCustomer(phone, lastSeenAt = new Date()) {
  if (!mongo.isEnabled()) return false;
  const normalized = normalizePhone(phone);
  if (!normalized) return false;
  try {
    const result = await (await mongo.collection('customers')).updateOne(
      { _id: normalized },
      { $set: { last_seen_at: lastSeenAt, updated_at: lastSeenAt } },
    );
    return result.matchedCount > 0;
  } catch {
    return false;
  }
}

function safeArray(rows) { return Array.isArray(rows) ? rows : []; }

async function queryRows(name, filter, sort, limit) {
  try {
    const collection = await mongo.collection(name);
    if (typeof collection?.find !== 'function') return [];
    return await collection.find(filter).sort(sort).limit(limit).toArray();
  } catch {
    return [];
  }
}

async function safeCount(name, filter) {
  try {
    const collection = await mongo.collection(name);
    if (typeof collection?.countDocuments === 'function') return await collection.countDocuments(filter);
    if (typeof collection?.find !== 'function') return 0;
    return (await collection.find(filter).limit(1000).toArray()).length;
  } catch {
    return 0;
  }
}

async function getCustomer360(phone) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) return null;
  const [customer, contact, notes, consentHistory, bookings, orders, savedItems, preferences, handoff, timeline, messageCount] = await Promise.all([
    getCustomer(normalized),
    (async () => {
      try { return await (await mongo.collection('whatsapp_contacts')).findOne({ _id: normalized }) || await (await mongo.collection('whatsapp_contacts')).findOne({ phone: normalized }); } catch { return null; }
    })(),
    queryRows('customer_notes', { phone: normalized }, { created_at: -1 }, 50),
    queryRows('consent_records', { phone: normalized }, { created_at: -1 }, 25),
    queryRows('bookings', { phone: normalized }, { created_at: -1 }, 50),
    queryRows('orders', { $or: [{ phone: normalized }, { customer_phone: normalized }] }, { created_at: -1 }, 50),
    queryRows('saved_items', { phone: normalized }, { created_at: -1 }, 50),
    (async () => {
      try { return await (await mongo.collection('user_preferences')).findOne({ _id: normalized }); } catch { return null; }
    })(),
    (async () => {
      try { return await (await mongo.collection('human_handoffs')).findOne({ _id: normalized }); } catch { return null; }
    })(),
    activities.timelineFor(normalized, 50),
    safeCount('messages', { phone: normalized }),
  ]);
  if (!customer && !contact && !bookings.length && !orders.length) return null;
  return {
    phone: normalized,
    masked_phone: maskPhone(normalized),
    customer: customer || {
      _id: normalized,
      phone: normalized,
      name: contact?.name || '',
      tags: safeArray(contact?.tags),
      status: 'lead',
      opted_in: contact?.opted_in === true,
    },
    consent: {
      opted_in: contact ? contact.opted_in === true : Boolean(customer?.opted_in),
      consent_at: contact?.consent_at || customer?.consent_at || null,
      consent_source: contact?.consent_source || customer?.consent_source || null,
      opted_out_at: contact?.opted_out_at || customer?.opted_out_at || null,
      history: consentHistory,
    },
    notes: safeArray(notes),
    bookings: safeArray(bookings),
    orders: safeArray(orders),
    saved_items: safeArray(savedItems),
    preferences: safeArray(preferences?.preferences),
    handoff: { active: handoff?.status === 'active', reason: handoff?.reason || null },
    timeline,
    metrics: {
      message_count: messageCount,
      booking_count: safeArray(bookings).length,
      order_count: safeArray(orders).length,
      note_count: safeArray(notes).length,
    },
  };
}

module.exports = {
  CUSTOMER_STATUSES, normalizePhone, normalizeTags, cleanText,
  recordConsentEvent, getConsentHistory,
  upsertCustomer, syncFromContact, getCustomer, listCustomers, updateCustomer, touchCustomer,
  addCustomerNote, listCustomerNotes, deleteCustomerNote,
  getCustomer360,
};
