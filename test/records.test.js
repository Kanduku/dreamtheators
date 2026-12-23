process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const mongo = require('../src/services/mongo');
const records = require('../src/services/records');

function matches(document, filter) {
  if (!filter) return true;
  if (filter.$and && !filter.$and.every((item) => matches(document, item))) return false;
  if (filter.$or && !filter.$or.some((item) => matches(document, item))) return false;
  return Object.entries(filter).every(([key, value]) => {
    if (key.startsWith('$')) return true;
    const current = document[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (value.$in) return value.$in.includes(current);
      if (value.$ne !== undefined) return current !== value.$ne;
      return true;
    }
    return current === value;
  });
}

class Collection {
  constructor() { this.rows = []; }

  async findOne(filter) { return this.rows.find((row) => matches(row, filter)) || null; }

  async insertOne(document) {
    if (document.message_id && this.rows.some((row) => row.message_id === document.message_id)) {
      throw Object.assign(new Error('duplicate key'), { code: 11000 });
    }
    this.rows.push({ ...document });
    return { insertedId: document._id };
  }

  async updateOne(filter, update, options = {}) {
    let row = this.rows.find((document) => matches(document, filter));
    if (!row && options.upsert) {
      row = { ...update.$setOnInsert, _id: filter._id };
      this.rows.push(row);
    }
    if (!row) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(row, update.$set || {});
    for (const [key, value] of Object.entries(update.$addToSet || {})) {
      row[key] ||= [];
      if (!row[key].includes(value)) row[key].push(value);
    }
    return { matchedCount: 1, modifiedCount: 1 };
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

  find(filter) {
    let rows = this.rows.filter((row) => matches(row, filter));
    const cursor = {
      sort: (spec) => {
        const [key, direction] = Object.entries(spec)[0];
        rows = rows.slice().sort((a, b) => direction * ((a[key]?.getTime?.() || 0) - (b[key]?.getTime?.() || 0)));
        return cursor;
      },
      limit: (count) => { rows = rows.slice(0, count); return cursor; },
      toArray: async () => rows.slice(),
    };
    return cursor;
  }
}

test('Mongo record services scope notes, preferences, conversations, orders, and bookings by sender', async () => {
  const originalUri = config.mongoUri;
  const originalCollection = mongo.collection;
  const originalTransaction = mongo.transaction;
  const collections = new Map();
  for (const name of [
    'saved_items', 'user_preferences', 'conversation_messages', 'orders', 'bookings',
    'messages', 'webhook_events', 'outbound_messages', 'unanswered_questions', 'nlu_review_cases',
    'conversation_memory', 'sessions', 'followups', 'reply_feedback', 'human_handoffs',
    'admin_expenses', 'admin_reminders',
  ]) {
    collections.set(name, new Collection());
  }
  config.mongoUri = 'mongodb://mock.invalid';
  mongo.collection = async (name) => collections.get(name);
  mongo.transaction = async (callback) => callback({ collection: (name) => collections.get(name) }, {});

  try {
    const note = await records.saveItem('user-a', 'Call the owner', 'note');
    await records.saveItem('user-b', 'Private note', 'note');
    const task = await records.saveItem('user-a', 'Send the proposal', 'task');
    assert.deepEqual((await records.listItems('user-a', 'note')).map((item) => item.text), ['Call the owner']);
    assert.equal(await records.markTaskDone('user-a', task._id), true);
    assert.equal(await records.markTaskDone('user-b', task._id), false);
    assert.equal(await records.deleteItem('user-a', note._id), true);
    assert.equal(await records.deleteItem('user-b', note._id), false);

    await records.savePreference('user-a', 'Prefers short replies');
    assert.deepEqual(await records.getPreferences('user-a'), ['Prefers short replies']);
    assert.equal(await records.recordConversation('user-a', 'user', 'Where is order A123?', {
      messageId: 'wamid.history-1',
      turnId: 'turn-1',
      speaker: 'customer',
      source: 'text',
    }), true);
    assert.equal(await records.recordConversation('user-a', 'user', 'Where is order A123?', {
      messageId: 'wamid.history-1',
      turnId: 'turn-1',
    }), false);
    const recent = await records.recentConversation('user-a');
    assert.equal(recent.length, 1);
    assert.equal(recent[0].message_id, 'wamid.history-1');
    assert.equal(recent[0].speaker, 'customer');

    await collections.get('orders').insertOne({ _id: 'A123', phone: 'user-a', status: 'shipped' });
    await collections.get('orders').insertOne({ _id: 'A123', phone: 'user-b', status: 'delivered' });
    assert.equal((await records.findOrder('user-a', 'A123')).status, 'shipped');
    assert.equal(await records.findOrder('user-a', 'missing'), null);

    await records.createBookingRequest({
      id: 'BKG-123',
      phone: 'user-a',
      name: 'Alex',
      service: 'Website consultation',
      preferredDateTime: 'Tomorrow at 3 PM',
      slotStates: {
        date: { value: '2026-12-24', certainty: 'confirmed', source: 'customer' },
        time: { value: '3 PM', certainty: 'confirmed', source: 'customer' },
      },
      slotHistory: [{ slot: 'time', from: '2 PM', to: '3 PM', at: new Date().toISOString() }],
      constraints: { timeRange: ['2 PM', '4 PM'], excludedWeekdays: ['monday', 'noday'] },
    });
    const bookingRecord = collections.get('bookings').rows.find((row) => row._id === 'BKG-123');
    assert.equal(bookingRecord.slot_states.time.certainty, 'confirmed');
    assert.deepEqual(bookingRecord.time_constraints.excludedWeekdays, ['monday']);
    assert.equal(bookingRecord.slot_history[0].to, '3 PM');
    assert.equal((await records.findBooking('user-a', 'BKG-123')).status, 'pending_owner_confirmation');
    assert.equal(await records.findBooking('user-b', 'BKG-123'), null);
    assert.equal(await records.cancelBooking('user-a', 'BKG-123'), true);
    assert.equal((await records.findBooking('user-a', 'BKG-123')).status, 'cancelled');

    const expense = await records.createExpense({
      ownerPhone: 'owner-a',
      amount: 250,
      currency: 'inr',
      description: 'Tea and snacks',
    });
    await records.createExpense({ ownerPhone: 'owner-b', amount: 500, description: 'Private expense' });
    assert.equal(expense.currency, 'INR');
    assert.equal(expense.description, 'Tea and snacks');
    assert.deepEqual((await records.listExpenses('owner-a')).map((item) => item.description), ['Tea and snacks']);

    const reminder = await records.createReminder({
      ownerPhone: 'owner-a',
      text: 'Call Sam',
      dueAt: new Date(Date.now() + 60_000),
    });
    await records.createReminder({
      ownerPhone: 'owner-b',
      text: 'Private reminder',
      dueAt: new Date(Date.now() + 120_000),
    });
    assert.deepEqual((await records.listReminders('owner-a')).map((item) => item.text), ['Call Sam']);
    assert.equal(await records.cancelReminder('owner-a', reminder._id), true);
    assert.equal(await records.cancelReminder('owner-b', reminder._id), false);

    await records.setHandoff('user-a', 'customer requested a person');
    await records.deleteUserData('user-a');
    assert.equal(await records.hasActiveHandoff('user-a'), false);
    assert.deepEqual(await records.getPreferences('user-a'), []);
  } finally {
    config.mongoUri = originalUri;
    mongo.collection = originalCollection;
    mongo.transaction = originalTransaction;
  }
});
