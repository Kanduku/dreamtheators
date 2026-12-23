process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const mongo = require('../src/services/mongo');
const bot = require('../src/services/bot');
const queue = require('../src/services/queue');

class EventCollection {
  constructor(events) { this.events = events; }

  find(filter) {
    let rows = this.events.filter((event) =>
      event.sender === filter.sender
      && event.sequence > filter.sequence.$gt
      && event.status === filter.status,
    );
    const cursor = {
      sort: (spec) => {
        const [field, direction] = Object.entries(spec)[0];
        rows = rows.slice().sort((a, b) => direction * (a[field] - b[field]));
        return cursor;
      },
      limit: (count) => { rows = rows.slice(0, count); return cursor; },
      toArray: async () => rows,
    };
    return cursor;
  }

  async findOne(filter) {
    return this.events.find((event) =>
      event.sender === filter.sender
      && event.sequence < filter.sequence.$lt
      && filter.status.$in.includes(event.status),
    ) || null;
  }

  async updateOne(filter, update) {
    const event = this.events.find((row) => row._id === filter._id);
    if (!event || event.status !== filter.status) return { matchedCount: 0, modifiedCount: 0 };
    if (filter.next_run_at && event.next_run_at > filter.next_run_at.$lte) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(event, update.$set || {});
    for (const key of Object.keys(update.$unset || {})) delete event[key];
    return { matchedCount: 1, modifiedCount: 1 };
  }
}

class LockCollection {
  constructor() { this.locks = new Map(); }
  async updateOne(filter, update) {
    const lock = this.locks.get(filter._id);
    if (!lock || lock.lease_until > filter.lease_until.$lte) return { matchedCount: 0 };
    Object.assign(lock, update.$set);
    return { matchedCount: 1 };
  }
  async insertOne(lock) {
    if (this.locks.has(lock._id)) throw Object.assign(new Error('duplicate key'), { code: 11000 });
    this.locks.set(lock._id, lock);
  }
  async deleteOne(filter) {
    const lock = this.locks.get(filter._id);
    if (lock?.token === filter.token) this.locks.delete(filter._id);
  }
}

test('Mongo queue retries failures with exponential backoff and preserves sender ordering', async () => {
  const originalUri = config.mongoUri;
  const originalCollection = mongo.collection;
  const originalHandler = bot.handleMessage;
  const events = [
    { _id: 'first', kind: 'wa_message', sender: 'sender-a', sequence: 1, status: 'pending', attempts: 0, next_run_at: new Date(0), payload: {} },
    { _id: 'second', kind: 'wa_message', sender: 'sender-a', sequence: 2, status: 'pending', attempts: 0, next_run_at: new Date(0), payload: {} },
  ];
  const eventCollection = new EventCollection(events);
  const lockCollection = new LockCollection();
  const before = Date.now();
  let processed = 0;
  config.mongoUri = 'mongodb://mock.invalid';
  mongo.collection = async (name) => name === 'sender_locks' ? lockCollection : eventCollection;
  bot.handleMessage = async () => { processed += 1; };

  try {
    await queue._test.processMongoEvent(events[1], eventCollection);
    assert.equal(processed, 0);
    assert.equal(events[1].status, 'pending');

    events[0].status = 'done';
    await queue._test.processMongoEvent(events[1], eventCollection);
    assert.equal(processed, 1);
    assert.equal(events[1].status, 'done');

    const failing = { _id: 'retry', kind: 'wa_message', sender: 'sender-b', sequence: 3, status: 'pending', attempts: 0, next_run_at: new Date(0), payload: {} };
    events.push(failing);
    bot.handleMessage = async () => { throw Object.assign(new Error('delivery failed'), { code: 'WHATSAPP_SEND_FAILED' }); };
    await queue._test.processMongoEvent(failing, eventCollection);
    assert.equal(failing.status, 'pending');
    assert.equal(failing.attempts, 1);
    assert.ok(failing.next_run_at.getTime() >= before + 1000);
    assert.match(failing.last_error, /Error \(WHATSAPP_SEND_FAILED\)/);
  } finally {
    config.mongoUri = originalUri;
    mongo.collection = originalCollection;
    bot.handleMessage = originalHandler;
  }
});

test('Mongo queue combines rapid consecutive text messages without losing message IDs', async () => {
  const originalUri = config.mongoUri;
  const originalOwnerPhone = config.ownerPhone;
  const originalCollection = mongo.collection;
  const originalHandler = bot.handleMessage;
  const firstAt = Date.now() - 3000;
  const firstMessage = { from: '919111222333', id: 'wamid.burst.1', type: 'text', text: { body: 'Can I book?' } };
  const secondMessage = { from: '919111222333', id: 'wamid.burst.2', type: 'text', text: { body: 'Actually, Friday instead.' } };
  const events = [
    { _id: 'burst-1', kind: 'wa_message', sender: firstMessage.from, sequence: 1, status: 'pending', attempts: 0, next_run_at: new Date(0), created_at: new Date(firstAt), payload: firstMessage },
    { _id: 'burst-2', kind: 'wa_message', sender: secondMessage.from, sequence: 2, status: 'pending', attempts: 0, next_run_at: new Date(0), created_at: new Date(firstAt + 1000), payload: secondMessage },
  ];
  const eventCollection = new EventCollection(events);
  const lockCollection = new LockCollection();
  let received;
  config.mongoUri = 'mongodb://mock.invalid';
  config.ownerPhone = '919999999999';
  mongo.collection = async (name) => name === 'sender_locks' ? lockCollection : eventCollection;
  bot.handleMessage = async (message) => { received = message; };

  try {
    await queue._test.processMongoEvent(events[0], eventCollection);
    assert.equal(received.text.body, 'Can I book?\nActually, Friday instead.');
    assert.deepEqual(received.burst_messages.map((message) => message.id), ['wamid.burst.1', 'wamid.burst.2']);
    assert.deepEqual(events.map((event) => event.status), ['done', 'done']);
  } finally {
    config.mongoUri = originalUri;
    config.ownerPhone = originalOwnerPhone;
    mongo.collection = originalCollection;
    bot.handleMessage = originalHandler;
  }
});

test('Mongo queue leaves text messages outside the 2-second burst window separate', async () => {
  const originalUri = config.mongoUri;
  const originalOwnerPhone = config.ownerPhone;
  const originalCollection = mongo.collection;
  const originalHandler = bot.handleMessage;
  const firstAt = Date.now() - 3000;
  const firstMessage = { from: '919111222333', id: 'wamid.separate.1', type: 'text', text: { body: 'First question?' } };
  const secondMessage = { from: '919111222333', id: 'wamid.separate.2', type: 'text', text: { body: 'Different question.' } };
  const events = [
    { _id: 'separate-1', kind: 'wa_message', sender: firstMessage.from, sequence: 1, status: 'pending', attempts: 0, next_run_at: new Date(0), created_at: new Date(firstAt), payload: firstMessage },
    { _id: 'separate-2', kind: 'wa_message', sender: secondMessage.from, sequence: 2, status: 'pending', attempts: 0, next_run_at: new Date(0), created_at: new Date(firstAt + 2100), payload: secondMessage },
  ];
  const eventCollection = new EventCollection(events);
  const lockCollection = new LockCollection();
  let received;
  config.mongoUri = 'mongodb://mock.invalid';
  config.ownerPhone = '919999999999';
  mongo.collection = async (name) => name === 'sender_locks' ? lockCollection : eventCollection;
  bot.handleMessage = async (message) => { received = message; };

  try {
    await queue._test.processMongoEvent(events[0], eventCollection);
    assert.equal(received.text.body, 'First question?');
    assert.equal(received.burst_messages, undefined);
    assert.equal(events[1].status, 'pending');
  } finally {
    config.mongoUri = originalUri;
    config.ownerPhone = originalOwnerPhone;
    mongo.collection = originalCollection;
    bot.handleMessage = originalHandler;
  }
});

test('Mongo webhook event is durably inserted with a sequence before enqueue succeeds', async () => {
  const originalUri = config.mongoUri;
  const originalCollection = mongo.collection;
  const originalTransaction = mongo.transaction;
  const stored = [];
  let sequence = 0;
  const events = {
    async insertOne(event) {
      if (stored.some((row) => row._id === event._id)) throw Object.assign(new Error('duplicate key'), { code: 11000 });
      stored.push(event);
    },
  };
  const counters = {
    async findOneAndUpdate() {
      sequence += 1;
      return { _id: 'webhook_events', value: sequence };
    },
  };
  const database = { collection: (name) => name === 'webhook_sequences' ? counters : events };
  config.mongoUri = 'mongodb://mock.invalid';
  mongo.transaction = async (callback) => callback(database, {});

  try {
    const message = { id: 'wamid-durable-test', from: 'sender-c', type: 'text', text: { body: 'OTP code is 123456' } };
    assert.equal(await queue.enqueueWhatsAppMessage(message), true);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].status, 'pending');
    assert.equal(stored[0].sequence, 1);
    assert.match(stored[0].payload.text.body, /\[redacted\]/);
    assert.equal(message.text.body, 'OTP code is 123456');
    assert.equal(await queue.enqueueWhatsAppMessage(message), true);
    assert.equal(stored.length, 1);
  } finally {
    config.mongoUri = originalUri;
    mongo.collection = originalCollection;
    mongo.transaction = originalTransaction;
  }
});
