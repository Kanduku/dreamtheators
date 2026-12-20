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

test('Gemini uses the configured default model, rewrites Hindi once, and stores only English history', async () => {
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
    const reply = generateCalls.length === 1
      ? '{"reply":"नमस्ते, मैं आपकी मदद कर सकता हूं।"}'
      : '{"reply":"I can assist you in English. What would you like to know?"}';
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
    assert.equal(reply, 'I can assist you in English. What would you like to know?');
    assert.equal(generateCalls.length, 2);
    assert.ok(generateCalls.every((url) => url.endsWith('/gemini-3.5-flash:generateContent')));
    const history = ai._test.getHistory('test-sender');
    assert.ok(history.length > 0);
    assert.ok(history.every((item) => item.role !== 'assistant' || ai.isEnglishReply(item.content)));
    assert.ok(history.every((item) => !/[\u0900-\u097F]/.test(item.content)));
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

test('failed English rewrite returns a safe English fallback and never stores the invalid reply', async () => {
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
    const { system_instruction: instruction } = JSON.parse(options.body);
    const reply = instruction.parts[0].text.includes('Translate and rewrite')
      ? '{"reply":"मैं आपकी मदद करूंगा।"}'
      : '{"reply":"मुझे बताइए कि मैं कैसे मदद कर सकता हूं।"}';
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
    assert.ok(ai.isEnglishReply(reply));
    assert.notEqual(reply, 'मुझे बताइए कि मैं कैसे मदद कर सकता हूं।');
    assert.ok(ai._test.getHistory('rewrite-failure').filter((item) => item.role === 'assistant').every((item) => ai.isEnglishReply(item.content)));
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
