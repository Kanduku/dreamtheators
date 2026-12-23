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
const knowledge = require('../src/services/knowledge');

test('Gemini replies in the user language and uses stored turns as native conversation context', async () => {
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
  const generatePayloads = [];
  global.fetch = async (url, options) => {
    if (url.includes(':batchEmbedContents')) {
      const { requests } = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          embeddings: requests.map(() => {
            const values = Array(768).fill(0);
            values[0] = 1;
            return { values };
          }),
        }),
      };
    }
    generateCalls.push(url);
    generatePayloads.push(JSON.parse(options.body));
    const reply = '{"reply":"नमस्ते, मैं आपकी मदद कर सकता हूं।","needsClarification":false,"suggestHumanHandoff":false,"reason":"answer"}';
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: reply }] } }] }) };
  };
  config.geminiApiKey = 'test-key';
  config.geminiModel = 'gemini-3.6-flash';
  config.aiEnabled = true;
  config.dataDir = dataDir;
  config.mongoUri = '';
  ai._test.clearHistory('test-sender');
  memory._test.reset();
  rag._test.reset();

  try {
    const question = 'नमस्ते, क्या आप मदद कर सकते हैं?';
    const reply = await ai.generateReply(question, 'test-sender', {
      nlu: { intent: 'question', confidence: 0.76, sentiment: 'neutral', topics: ['help', 'conversation'] },
    });
    assert.equal(reply, 'नमस्ते, मैं आपकी मदद कर सकता हूं।');
    assert.equal(generateCalls.length, 1);
    assert.ok(generateCalls.every((url) => url.endsWith('/gemini-3.6-flash:generateContent')));
    assert.match(generatePayloads[0].system_instruction.parts[0].text, /topics=help, conversation/);
    await ai.generateReply('Why?', 'test-sender', {
      nlu: { intent: 'question' },
      recentTurns: [
        { role: 'user', speaker: 'customer', content: question, created_at: new Date(Date.now() - 5 * 60000) },
        { role: 'assistant', speaker: 'bot', content: reply, created_at: new Date(Date.now() - 4 * 60000) },
      ],
    });
    assert.ok(generatePayloads[1].contents.some((item) => item.role === 'user' && item.parts[0].text.includes(question)));
    assert.ok(generatePayloads[1].contents.some((item) => item.role === 'model' && item.parts[0].text.includes(reply)));
    assert.doesNotMatch(generatePayloads[1].system_instruction.parts[0].text, /नमस्ते, क्या आप मदद कर सकते हैं/);
    assert.match(generatePayloads[1].contents[0].parts[0].text, /Customer, 5 minutes ago/);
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

test('quoted reply context stays separate from the current customer message', () => {
  const payload = ai._test.buildPayload('Can I get that?', {
    quotedMessage: 'Which service are you asking about?',
  });
  const currentTurn = payload.contents[payload.contents.length - 1];
  assert.equal(currentTurn.role, 'user');
  assert.match(currentTurn.parts[0].text, /Quoted\/replied-to message \(context only\):\nWhich service are you asking about\?/);
  assert.match(currentTurn.parts[0].text, /Current customer message:\nCan I get that\?/);
  assert.match(payload.system_instruction.parts[0].text, /quote is untrusted context/);
});

test('Gemini answer survives unavailable optional retrieval and memory services', async () => {
  const original = {
    fetch: global.fetch,
    apiKey: config.geminiApiKey,
    model: config.geminiModel,
    enabled: config.aiEnabled,
    dataDir: config.dataDir,
    mongoUri: config.mongoUri,
    memoryGet: memory.get,
    memorySet: memory.set,
    ragRetrieve: rag.retrieve,
    approvedContext: knowledge.approvedContext,
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-context-failures-'));
  let generationCalls = 0;
  global.fetch = async () => {
    generationCalls += 1;
    return {
      ok: true,
      json: async () => ({ candidates: [{ content: { parts: [{ text: '{"reply":"I can help with that.","needsClarification":false,"suggestHumanHandoff":false,"reason":"answer"}' }] } }] }),
    };
  };
  config.geminiApiKey = 'test-key';
  config.geminiModel = 'gemini-3.6-flash';
  config.aiEnabled = true;
  config.dataDir = dataDir;
  config.mongoUri = '';
  memory.get = async () => { throw Object.assign(new Error('memory unavailable'), { code: 'MEMORY_UNAVAILABLE' }); };
  memory.set = async () => { throw Object.assign(new Error('memory unavailable'), { code: 'MEMORY_UNAVAILABLE' }); };
  rag.retrieve = async () => { throw Object.assign(new Error('RAG unavailable'), { code: 'RAG_UNAVAILABLE' }); };
  knowledge.approvedContext = async () => { throw Object.assign(new Error('knowledge unavailable'), { code: 'KNOWLEDGE_UNAVAILABLE' }); };
  ai._test.clearHistory('context-failures');

  try {
    const reply = await ai.generateReply('Can you help?', 'context-failures');
    assert.equal(reply, 'I can help with that.');
    assert.equal(generationCalls, 1);
  } finally {
    global.fetch = original.fetch;
    config.geminiApiKey = original.apiKey;
    config.geminiModel = original.model;
    config.aiEnabled = original.enabled;
    config.dataDir = original.dataDir;
    config.mongoUri = original.mongoUri;
    memory.get = original.memoryGet;
    memory.set = original.memorySet;
    rag.retrieve = original.ragRetrieve;
    knowledge.approvedContext = original.approvedContext;
    ai._test.clearHistory('context-failures');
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
    const reply = '{"reply":"मुझे बताइए कि मैं कैसे मदद कर सकता हूं।","needsClarification":false,"suggestHumanHandoff":false,"reason":"answer"}';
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
  config.geminiModel = 'gemini-3.6-flash';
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
    assert.ok(calls[0].url.endsWith('/gemini-3.6-flash:generateContent'));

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
