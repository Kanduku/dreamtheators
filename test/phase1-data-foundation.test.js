process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const mongo = require('../src/services/mongo');
const customers = require('../src/services/customers');
const activities = require('../src/services/activities');
const governance = require('../src/services/governance');
const overview = require('../src/services/overview');
const settings = require('../src/services/settings');
const { createApp } = require('../src/app');
const migration001 = require('../scripts/migrations/001-customer-backfill');
const migration002 = require('../scripts/migrations/002-activity-backfill');

function matches(document, filter) {
  if (!filter || !Object.keys(filter).length) return true;
  if (filter.$and && !filter.$and.every((item) => matches(document, item))) return false;
  if (filter.$or && !filter.$or.some((item) => matches(document, item))) return false;
  return Object.entries(filter).every(([key, value]) => {
    if (key.startsWith('$')) return true;
    const current = document[key];
    if (value instanceof RegExp) return value.test(String(current ?? ''));
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (value.$in) return value.$in.includes(current);
      if (value.$ne !== undefined) return current !== value.$ne;
      if (value.$gte !== undefined && !(new Date(current) >= new Date(value.$gte))) return false;
      if (value.$lte !== undefined && !(new Date(current) <= new Date(value.$lte))) return false;
      return true;
    }
    return Array.isArray(current) && typeof value === 'string' ? current.includes(value) : current === value;
  });
}

class Collection {
  constructor(name) { this.name = name; this.rows = []; }

  async findOne(filter) { return this.rows.find((row) => matches(row, filter)) || null; }

  async insertOne(document) {
    if (this.rows.some((row) => row._id === document._id)) {
      const err = new Error('duplicate key error');
      err.code = 11000;
      throw err;
    }
    this.rows.push(structuredClone(document));
    return { insertedId: document._id };
  }

  async updateOne(filter, update, options = {}) {
    let row = this.rows.find((document) => matches(document, filter));
    if (!row && options.upsert) {
      row = { ...structuredClone(update.$setOnInsert || {}), _id: filter._id ?? filter.phone };
      this.rows.push(row);
    }
    if (!row) return { matchedCount: 0, modifiedCount: 0 };
    applyUpdate(row, update);
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async updateMany(filter, update) {
    let modified = 0;
    for (const row of this.rows) {
      if (matches(row, filter)) { applyUpdate(row, update); modified += 1; }
    }
    return { matchedCount: modified, modifiedCount: modified };
  }

  async deleteOne(filter) {
    const index = this.rows.findIndex((row) => matches(row, filter));
    if (index < 0) return { deletedCount: 0 };
    this.rows.splice(index, 1);
    return { deletedCount: 1 };
  }

  async deleteMany(filter) {
    const before = this.rows.length;
    this.rows = this.rows.filter((row) => !matches(row, filter));
    return { deletedCount: before - this.rows.length };
  }

  async countDocuments(filter = {}) { return this.rows.filter((row) => matches(row, filter)).length; }

  find(filter = {}) {
    let rows = this.rows.filter((row) => matches(row, filter));
    const cursor = {
      sort: (spec) => {
        const [key, direction] = Object.entries(spec)[0];
        rows = rows.slice().sort((a, b) => direction * ((new Date(a[key] || 0).getTime()) - (new Date(b[key] || 0).getTime())));
        return cursor;
      },
      skip: (count) => { rows = rows.slice(count); return cursor; },
      limit: (count) => { rows = rows.slice(0, count); return cursor; },
      toArray: async () => structuredClone(rows),
    };
    return cursor;
  }
}

function applyUpdate(row, update) {
  for (const [key, value] of Object.entries(update.$set || {})) row[key] = structuredClone(value);
  for (const [key, value] of Object.entries(update.$unset || {})) delete row[key];
  for (const [key, value] of Object.entries(update.$addToSet || {})) {
    row[key] ||= [];
    if (!row[key].includes(value)) row[key].push(value);
  }
}

const COLLECTION_NAMES = [
  'customers', 'customer_notes', 'customer_activities', 'consent_records',
  'data_export_requests', 'data_deletion_requests', 'system_settings',
  'whatsapp_contacts', 'messages', 'bookings', 'orders', 'saved_items',
  'user_preferences', 'human_handoffs', 'conversation_messages',
  'unanswered_questions', 'nlu_review_cases', 'conversation_memory', 'sessions', 'followups',
  'webhook_events', 'outbound_messages', 'reply_feedback', 'admin_expenses',
  'admin_reminders', 'audit_logs', 'owner_schedule',
];

function setupMongoMock() {
  const collections = new Map(COLLECTION_NAMES.map((name) => [name, new Collection(name)]));
  const previous = {
    mongoUri: config.mongoUri,
    adminDashboardToken: config.adminDashboardToken,
    isEnabled: mongo.isEnabled,
    collection: mongo.collection,
    transaction: mongo.transaction,
    connect: mongo.connect,
    close: mongo.close,
  };
  config.mongoUri = 'mongodb://mock.invalid';
  config.adminDashboardToken = 'phase1-dashboard-key-0123456789';
  mongo.isEnabled = () => true;
  mongo.collection = async (name) => {
    if (!collections.has(name)) throw new Error(`Unexpected collection ${name}`);
    return collections.get(name);
  };
  mongo.transaction = async (callback) => callback({ collection: (name) => collections.get(name) }, {});
  mongo.connect = async () => ({});
  mongo.close = async () => {};
  return {
    collections,
    restore() {
      Object.assign(config, { mongoUri: previous.mongoUri, adminDashboardToken: previous.adminDashboardToken });
      Object.assign(mongo, { isEnabled: previous.isEnabled, collection: previous.collection, transaction: previous.transaction, connect: previous.connect, close: previous.close });
    },
  };
}

test('customers service deduplicates identity, merges tags, and records consent history', async () => {
  const mock = setupMongoMock();
  try {
    const first = await customers.upsertCustomer({ phone: '+91 98765 43210', name: 'Ananya', tags: ['vip', 'Theatre'], optedIn: true, consentSource: 'owner_dashboard' });
    assert.equal(first._id, '919876543210');
    assert.deepEqual(first.tags, ['vip', 'theatre']);
    assert.equal(first.opted_in, true);

    const second = await customers.upsertCustomer({ phone: '919876543210', name: '', tags: ['regular'], status: 'active' });
    assert.equal(second.name, 'Ananya');
    assert.deepEqual(second.tags, ['vip', 'theatre', 'regular']);
    assert.equal(second.status, 'active');
    assert.equal(second.opted_in, true);

    const consent = await customers.getConsentHistory('919876543210');
    assert.equal(consent.length, 1);
    assert.equal(consent[0].opted_in, true);

    const synced = await customers.syncFromContact({ phone: '919876543210', name: 'Ananya Rao', tags: ['vip'], opted_in: false, opt_out_source: 'whatsapp_keyword' });
    assert.equal(synced.opted_in, false);
    assert.equal(synced.name, 'Ananya Rao');
    assert.equal((await customers.getConsentHistory('919876543210')).length, 2);

    const listed = await customers.listCustomers({ search: 'ananya', status: 'active' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]._id, '919876543210');
    assert.equal(await customers.updateCustomer('919876543210', { status: 'vip' }).then((c) => c.status), 'vip');
    await assert.rejects(customers.updateCustomer('919876543210', { status: 'unknown' }), /Invalid customer status/);
  } finally { mock.restore(); }
});

test('activity logging is idempotent and timeline merges legacy records', async () => {
  const mock = setupMongoMock();
  try {
    const first = await activities.logActivity({ phone: '919876543210', type: 'note_added', summary: 'Called about tickets', idempotencyKey: 'legacy:note:1' });
    const repeat = await activities.logActivity({ phone: '919876543210', type: 'note_added', summary: 'Called about tickets', idempotencyKey: 'legacy:note:1' });
    assert.equal(first._id, repeat._id);
    assert.equal(mock.collections.get('customer_activities').rows.length, 1);

    await mock.collections.get('bookings').insertOne({ _id: 'BKG-1', phone: '919876543210', status: 'confirmed', service: 'Stage booking', created_at: new Date() });
    await mock.collections.get('messages').insertOne({ _id: 'wa-1', phone: '919876543210', text: 'Hello there', createdAt: new Date() });
    const timeline = await activities.timelineFor('919876543210', 20);
    assert.equal(timeline.length, 3);
    assert.ok(timeline.some((entry) => entry.type === 'booking_confirmed'));
    assert.ok(timeline.some((entry) => entry.type === 'note_added'));
    await assert.rejects(activities.logActivity({ phone: '919876543210', type: 'invalid_type' }), /Invalid activity type/);
  } finally { mock.restore(); }
});

test('governance export packages customer data and confirmed deletion purges PII', async () => {
  const mock = setupMongoMock();
  try {
    await customers.upsertCustomer({ phone: '919876543210', name: 'Priya', optedIn: true, consentSource: 'owner_dashboard' });
    await customers.addCustomerNote('919876543210', 'Prefers evening shows');

    const exportReq = await governance.createExportRequest('919876543210');
    assert.equal(exportReq.status, 'ready');
    assert.equal(exportReq.payload.customer.name, 'Priya');
    assert.equal(exportReq.payload.notes.length, 1);

    await assert.rejects(
      governance.createDeletionRequest('919876543210', { confirm: false }),
      /DELETION_CONFIRMATION_REQUIRED/,
    );
    const deletion = await governance.createDeletionRequest('919876543210', { confirm: true });
    assert.equal(deletion.status, 'completed');
    assert.ok(deletion.deleted_count >= 4);
    assert.equal(await customers.getCustomer('919876543210'), null);
    assert.equal(mock.collections.get('whatsapp_contacts').rows.length, 0);
    assert.equal(mock.collections.get('customer_notes').rows.length, 0);
    assert.equal(mock.collections.get('customer_activities').rows.length, 0);
    const exportRow = mock.collections.get('data_export_requests').rows[0];
    assert.equal(exportRow.payload, undefined);
    assert.equal(exportRow.phone, undefined);
    assert.equal(exportRow.status, 'purged');
    const consent = mock.collections.get('consent_records').rows[0];
    assert.equal(consent.anonymized, true);
    assert.notEqual(consent.phone, '919876543210');
    assert.ok(mock.collections.get('audit_logs').rows.length >= 2);
  } finally { mock.restore(); }
});

test('overview and settings report verified business profile and baseline KPIs', async () => {
  const mock = setupMongoMock();
  try {
    await customers.upsertCustomer({ phone: '919876543210', name: 'Ravi', optedIn: true });
    await mock.collections.get('bookings').insertOne({ _id: 'BKG-1', phone: '919876543210', status: 'pending_owner_confirmation', created_at: new Date() });
    const summary = await overview.getOverview();
    assert.equal(summary.customers.total, 1);
    assert.equal(summary.customers.opted_in, 1);
    assert.equal(summary.requests.pending_bookings, 1);

    const profile = await settings.saveBusinessProfile({
      businessName: 'Dream Theatres',
      description: 'Live theatre productions in Hyderabad',
      services: [{ name: 'Stage rental', description: 'Auditorium for performances', priceHint: 'Quote on request', approved: true }],
      verified: true,
    });
    assert.equal(profile.verified, true);
    assert.equal(profile.services[0].approved, true);
    assert.deepEqual(await settings.getBusinessProfile(), profile);
    await assert.rejects(settings.saveBusinessProfile({ businessName: '' }), /ZodError|too_small|Invalid/);
  } finally { mock.restore(); }
});

test('migration scripts are idempotent and refuse local-only mode', async () => {
  const mock = setupMongoMock();
  try {
    await mock.collections.get('whatsapp_contacts').insertOne({ _id: '919876543210', phone: '919876543210', name: 'Meera', tags: ['vip'], opted_in: true, consent_source: 'owner_dashboard' });
    await mock.collections.get('bookings').insertOne({ _id: 'BKG-9', phone: '919876543210', status: 'pending_owner_confirmation', created_at: new Date() });
    await mock.collections.get('messages').insertOne({ _id: 'wa-9', phone: '919876543210', text: 'Hi', createdAt: new Date() });

    const first = await migration001.run();
    const second = await migration001.run();
    assert.equal(first.created, 1);
    assert.equal(second.created, 0);
    assert.equal(second.updated, 1);
    assert.equal(mock.collections.get('customers').rows.length, 1);

    const beforeActivities = mock.collections.get('customer_activities').rows.length;
    const a1 = await migration002.run();
    const a2 = await migration002.run();
    assert.equal(a1.created, 2);
    assert.equal(mock.collections.get('customer_activities').rows.length, beforeActivities + 2);
    assert.equal(a2.scanned, 2);
    assert.equal(mock.collections.get('customer_activities').rows.length, beforeActivities + 2);
  } finally { mock.restore(); }

  const previousUri = config.mongoUri;
  const previousEnabled = mongo.isEnabled;
  config.mongoUri = '';
  mongo.isEnabled = () => false;
  try {
    await assert.rejects(migration001.run(), /MONGODB_URI is required/);
  } finally {
    config.mongoUri = previousUri;
    mongo.isEnabled = previousEnabled;
  }
});

test('Phase 1 admin endpoints enforce bearer auth and serve customer/governance APIs', async () => {
  const mock = setupMongoMock();
  const server = createApp().listen(0);
  const base = `http://localhost:${server.address().port}`;
  const headers = { Authorization: 'Bearer phase1-dashboard-key-0123456789', 'Content-Type': 'application/json' };
  try {
    const unauthenticated = await fetch(`${base}/api/admin/overview`);
    assert.equal(unauthenticated.status, 401);

    const post = await fetch(`${base}/api/admin/recipients`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone: '+919876543210', name: 'Kavya', tags: ['theatre'], contact: '9876543210', consent: true }),
    });
    assert.equal(post.status, 201);
    assert.equal((await customers.getCustomer('919876543210')).name, 'Kavya');

    const customer = await (await fetch(`${base}/api/admin/customers/919876543210`, { headers })).json();
    assert.equal(customer.consent.opted_in, true);
    assert.equal(customer.masked_phone, '91********10');

    const patch = await fetch(`${base}/api/admin/customers/919876543210`, {
      method: 'PATCH', headers, body: JSON.stringify({ status: 'active', tags: ['regular'] }),
    });
    assert.equal(patch.status, 200);
    assert.equal((await patch.json()).status, 'active');

    const note = await fetch(`${base}/api/admin/customers/919876543210/notes`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'Interested in weekend slots' }),
    });
    assert.equal(note.status, 201);
    const noteId = (await note.json())._id;
    const notes = await (await fetch(`${base}/api/admin/customers/919876543210/notes`, { headers })).json();
    assert.equal(notes.length, 1);
    assert.equal((await fetch(`${base}/api/admin/customers/919876543210/notes/${noteId}`, { method: 'DELETE', headers })).status, 200);

    const timeline = await (await fetch(`${base}/api/admin/customers/919876543210/activities`, { headers })).json();
    assert.ok(timeline.some((entry) => entry.type === 'consent_granted'));

    const ex = await fetch(`${base}/api/admin/data-requests/export`, {
      method: 'POST', headers, body: JSON.stringify({ phone: '919876543210' }),
    });
    assert.equal(ex.status, 201);
    const exportId = (await ex.json())._id;
    const payload = await (await fetch(`${base}/api/admin/data-requests/exports/${exportId}`, { headers })).json();
    assert.equal(payload.phone, '919876543210');

    const unconfirmed = await fetch(`${base}/api/admin/data-requests/delete`, {
      method: 'POST', headers, body: JSON.stringify({ phone: '919876543210' }),
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal((await unconfirmed.json()).error, 'deletion_confirmation_required');

    const profileSave = await fetch(`${base}/api/admin/business-profile`, {
      method: 'PUT', headers,
      body: JSON.stringify({ businessName: 'Dream Theatres', services: [{ name: 'Sound setup', approved: true }], verified: true }),
    });
    assert.equal(profileSave.status, 200);
    assert.equal((await (await fetch(`${base}/api/admin/business-profile`, { headers })).json()).verified, true);

    const requests = await (await fetch(`${base}/api/admin/data-requests`, { headers })).json();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].payload, undefined);

    const confirmed = await fetch(`${base}/api/admin/data-requests/delete`, {
      method: 'POST', headers, body: JSON.stringify({ phone: '919876543210', confirm: true }),
    });
    assert.equal(confirmed.status, 200);
    assert.equal((await confirmed.json()).status, 'completed');
    assert.equal((await fetch(`${base}/api/admin/customers/919876543210`, { headers })).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    mock.restore();
  }
});

test('Phase 1 collections are whitelisted in mongo.js', async () => {
  const previous = config.mongoUri;
  config.mongoUri = '';
  try {
    await assert.rejects(mongo.collection('customers'), /MONGODB_URI is not configured/);
    await assert.rejects(mongo.collection('unknown_collection'), /Unknown MongoDB collection/);
  } finally {
    config.mongoUri = previous;
  }
});
