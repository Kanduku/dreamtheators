process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const mongo = require('../src/services/mongo');
const messages = require('../src/services/messages');
const sessions = require('../src/services/sessions');
const memory = require('../src/services/memory');
const rag = require('../src/services/rag');

class FakeCollection {
  constructor() {
    this.documents = new Map();
  }

  async findOne(filter) {
    const record = this.documents.get(filter._id);
    if (!record) return null;
    if (filter.fingerprint && record.fingerprint !== filter.fingerprint) return null;
    if (filter.expiresAt?.$gt && record.expiresAt <= filter.expiresAt.$gt) return null;
    return record;
  }

  async updateOne(filter, update, options = {}) {
    const previous = this.documents.get(filter._id);
    if (!previous && !options.upsert) return { matchedCount: 0, modifiedCount: 0 };
    const next = { ...(previous || {}), ...update.$set, _id: filter._id };
    this.documents.set(filter._id, next);
    return { matchedCount: previous ? 1 : 0, modifiedCount: 1 };
  }

  async replaceOne(filter, replacement) {
    this.documents.set(filter._id, replacement);
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async deleteOne(filter) {
    return { deletedCount: this.documents.delete(filter._id) ? 1 : 0 };
  }

  async deleteMany(filter) {
    let deletedCount = 0;
    for (const [id, record] of this.documents) {
      if (filter.phone && record.phone !== filter.phone) continue;
      if (filter.createdAt?.$lt && record.createdAt >= filter.createdAt.$lt) continue;
      this.documents.delete(id);
      deletedCount += 1;
    }
    return { deletedCount };
  }

  find() {
    let limit = Infinity;
    const cursor = {
      sort: () => cursor,
      limit: (value) => { limit = value; return cursor; },
      toArray: async () => [...this.documents.values()].slice(0, limit),
    };
    return cursor;
  }
}

test('Mongo startup diagnostics show server-selection causes without exposing URI credentials', () => {
  const cause = new Error('getaddrinfo ENOTFOUND atlas.example');
  cause.code = 'ENOTFOUND';
  const error = new Error('Server selection failed for mongodb+srv://db-user:secret@atlas.example/?retryWrites=true');
  error.name = 'MongoServerSelectionError';
  error.reason = {
    servers: new Map([['atlas.example:27017', { type: 'Unknown', error: cause }]]),
  };

  const details = mongo.connectionErrorDetails(error);
  assert.equal(details.name, 'MongoServerSelectionError');
  assert.match(details.message, /redacted MongoDB URI/);
  assert.equal(details.servers[0].error.code, 'ENOTFOUND');
  assert.doesNotMatch(JSON.stringify(details), /db-user|secret/);
});

test('Mongo-backed message, session, memory, and RAG stores use collections without network access', async () => {
  const originalUri = config.mongoUri;
  const originalApiKey = config.geminiApiKey;
  const originalCollection = mongo.collection;
  const originalFetch = global.fetch;
  const collections = new Map();
  for (const name of ['messages', 'sessions', 'conversation_memory', 'rag_index']) {
    collections.set(name, new FakeCollection());
  }
  config.mongoUri = 'mongodb://mock.invalid';
  config.geminiApiKey = 'test-gemini-key';
  mongo.collection = async (name) => collections.get(name);

  try {
    assert.equal(await messages.saveMessage({
      id: 'test-message',
      phone: '919999999999',
      text: 'Need project details',
      createdAt: new Date().toISOString(),
    }), true);
    assert.equal((await messages.getById('test-message')).text, 'Need project details');
    assert.equal(await messages.markHandled('test-message'), true);
    assert.equal((await messages.getById('test-message')).status, 'handled');
    assert.equal(await messages.deleteForPhone('919999999999'), 1);
    assert.equal(await messages.getById('test-message'), null);

    await sessions.set('919999999999', { step: 'contact', data: { name: 'Test' } });
    assert.equal((await sessions.get('919999999999')).data.name, 'Test');
    await sessions.clear('919999999999');
    assert.equal(await sessions.get('919999999999'), null);

    await memory.set('919999999999', 'Recent project discussion');
    assert.equal(await memory.get('919999999999'), 'Recent project discussion');
    assert.equal(await memory.remove('919999999999'), true);

    let documentEmbeddingCalls = 0;
    global.fetch = async (_url, options) => {
      const requests = JSON.parse(options.body).requests;
      if (requests[0].taskType === 'RETRIEVAL_DOCUMENT') documentEmbeddingCalls += 1;
      return {
        ok: true,
        json: async () => ({
          embeddings: requests.map((request) => {
            const vector = Array(rag._test.EMBEDDING_DIMENSIONS).fill(0);
            vector[/pricing/i.test(request.content.parts[0].text) ? 0 : 1] = 1;
            return { values: vector };
          }),
        }),
      };
    };
    rag._test.reset();
    const first = await rag.retrieve('How is pricing determined?');
    assert.equal(first.mode, 'semantic');
    assert.equal(documentEmbeddingCalls, 1);

    rag._test.reset();
    const second = await rag.retrieve('How is pricing determined?');
    assert.equal(second.mode, 'semantic');
    assert.equal(documentEmbeddingCalls, 1);
    assert.ok(collections.get('rag_index').documents.get('active').documents.length > 0);
  } finally {
    config.mongoUri = originalUri;
    config.geminiApiKey = originalApiKey;
    mongo.collection = originalCollection;
    global.fetch = originalFetch;
    rag._test.reset();
  }
});
