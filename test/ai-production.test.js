process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../src/config');
const ai = require('../src/services/ai');
const memory = require('../src/services/memory');
const rag = require('../src/services/rag');

test('Gemini replies in the user language and stores the validated reply', async () => {
  const originalFetch = global.fetch;
  const original = {
    apiKey: config.geminiApiKey,
    model: config.geminiModel,
    enabled: config.aiEnabled,
    dataDir: config.dataDir,
    mongoUri: config.mongoUri,
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-production-'));
  const generateCalls = [];
  global.fetch = async (url, options) => {
    if (url.includes(':batchEmbedContents')) {
      const { requests } = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          embeddings: requests.map(() => {
            const values = Array(ai._test.DEFAULT_MODEL === 'gemini-3.5-flash' ? 768 : 768).fill(0);
            values[0] = 1;
            return { values };
          }),
        }),
      };
    }
    generateCalls.push(url);
    const reply = '{"reply":"नमस्ते, मैं आपकी मदद कर सकता हूं।"}';
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: reply }] } }] }) };
  };
  config.geminiApiKey = 'test-key';
  config.geminiModel = 'gemini-3.5-flash';
  config.aiEnabled = true;
  config.dataDir = dataDir;
  config.mongoUri = '';
  ai._test.clearHistory('test-sender');
  memory._test.reset();
  rag._test.reset();

  try {
    const reply = await ai.generateReply('नमस्ते, क्या आप मदद कर सकते हैं?', 'test-sender', { nlu: { intent: 'question' } });
    assert.equal(reply, 'नमस्ते, मैं आपकी मदद कर सकता हूं।');
    assert.equal(generateCalls.length, 1);
    assert.ok(generateCalls.every((url) => url.endsWith('/gemini-3.5-flash:generateContent')));
    const history = ai._test.getHistory('test-sender');
    assert.ok(history.length > 0);
    assert.ok(history.some((item) => item.role === 'assistant' && /[\u0900-\u097F]/.test(item.content)));
  } finally {
    global.fetch = originalFetch;
    config.geminiApiKey = original.apiKey;
    config.geminiModel = original.model;
    config.aiEnabled = original.enabled;
    config.dataDir = original.dataDir;
    config.mongoUri = original.mongoUri;
    ai._test.clearHistory('test-sender');
    memory._test.reset();
    rag._test.reset();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('non-English output is accepted without forced translation', async () => {
  const originalFetch = global.fetch;
  const originalKey = config.geminiApiKey;
  const originalDataDir = config.dataDir;
  const originalMongoUri = config.mongoUri;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-rewrite-failure-'));
  global.fetch = async (url, options) => {
    if (url.includes(':batchEmbedContents')) {
      const { requests } = JSON.parse(options.body);
      return { ok: true, json: async () => ({ embeddings: requests.map(() => ({ values: Array(768).fill(0).map((_, i) => i === 0 ? 1 : 0) })) }) };
    }
    const reply = '{"reply":"मुझे बताइए कि मैं कैसे मदद कर सकता हूं।"}';
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: reply }] } }] }) };
  };
  config.geminiApiKey = 'test-key';
  config.dataDir = dataDir;
  config.mongoUri = '';
  ai._test.clearHistory('rewrite-failure');
  memory._test.reset();
  rag._test.reset();
  try {
    const reply = await ai.generateReply('Mujhe help chahiye', 'rewrite-failure');
    assert.equal(reply, 'मुझे बताइए कि मैं कैसे मदद कर सकता हूं।');
    assert.ok(ai._test.getHistory('rewrite-failure').some((item) => item.role === 'assistant' && /[\u0900-\u097F]/.test(item.content)));
  } finally {
    global.fetch = originalFetch;
    config.geminiApiKey = originalKey;
    config.dataDir = originalDataDir;
    config.mongoUri = originalMongoUri;
    ai._test.clearHistory('rewrite-failure');
    memory._test.reset();
    rag._test.reset();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('receipt extraction accepts only structured visible facts from the configured Gemini model', async () => {
  const originalFetch = global.fetch;
  const original = {
    apiKey: config.geminiApiKey,
    model: config.geminiModel,
    enabled: config.aiEnabled,
  };
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return {
      ok: true,
      json: async () => ({
        candidates: [{
          content: {
            parts: [{
              text: '{"isReceipt":true,"amount":250.5,"currency":"inr","description":"Tea and snacks","date":"2025-03-10"}',
            }],
          },
        }],
      }),
    };
  };
  config.geminiApiKey = 'test-key';
  config.geminiModel = 'gemini-3.5-flash';
  config.aiEnabled = true;
  try {
    const receipt = await ai.extractReceiptFacts(Buffer.from('image'), 'image/jpeg');
    assert.deepEqual(receipt, {
      isReceipt: true,
      amount: 250.5,
      currency: 'INR',
      description: 'Tea and snacks',
      spentAt: new Date('2025-03-10T00:00:00.000Z'),
    });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith('/gemini-3.5-flash:generateContent'));

    global.fetch = async () => ({
      ok: true,
      json: async () => ({ candidates: [{ content: { parts: [{ text: '{"isReceipt":true,"amount":500,"currency":null,"description":"Cafe","date":"2025-02-31"}' }] } }] }),
    });
    const invalidDate = await ai.extractReceiptFacts(Buffer.from('image'), 'image/jpeg');
    assert.equal(invalidDate.spentAt, null);
    assert.equal(invalidDate.currency, null);
  } finally {
    global.fetch = originalFetch;
    config.geminiApiKey = original.apiKey;
    config.geminiModel = original.model;
    config.aiEnabled = original.enabled;
  }
});
