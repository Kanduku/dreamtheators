process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../src/config');
const rag = require('../src/services/rag');

test('knowledge chunks stay bounded and retain overlap', () => {
  const chunks = rag._test.chunkText('alpha '.repeat(500), 300, 40);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 300));
  assert.ok(chunks.some((chunk, index) => index > 0 && chunks[index - 1].slice(-40) === chunk.slice(0, 40)));
});

test('RAG documents include approved facts and filter sample profile placeholders', () => {
  const docs = rag._test.createDocuments();
  assert.ok(docs.some((doc) => /don’t have verified pricing information/i.test(doc.text)));
  assert.ok(docs.every((doc) => !/Your Name|your@email\.com|your-website\.com|Project One|XXXXXXXX/i.test(doc.text)));
});

test('semantic ranking returns only relevant vectors above the confidence threshold', () => {
  const relevant = Array(rag._test.EMBEDDING_DIMENSIONS).fill(0);
  const unrelated = Array(rag._test.EMBEDDING_DIMENSIONS).fill(0);
  relevant[0] = 1;
  unrelated[1] = 1;
  const ranked = rag._test.vectorRank(relevant, [
    { source: 'faq', title: 'Relevant', text: 'matched fact', vector: relevant },
    { source: 'faq', title: 'Unrelated', text: 'unmatched fact', vector: unrelated },
  ]);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].title, 'Relevant');
  assert.equal(ranked[0].score, 1);
});

test('lexical fallback avoids returning documents with no matching terms', () => {
  const ranked = rag._test.lexicalRank('what is DDoS', [
    { source: 'faq', title: 'Pricing', text: 'Pricing depends on project scope.' },
  ]);
  assert.equal(ranked.length, 0);
});

test('lexical retrieval tokenizes Telugu text', () => {
  const ranked = rag._test.lexicalRank('అపాయింట్మెంట్', [
    { source: 'faq', title: 'సమావేశం', text: 'అపాయింట్మెంట్ వివరాలు' },
    { source: 'faq', title: 'ధర', text: 'ప్రాజెక్ట్ ధర' },
  ]);
  assert.equal(ranked.length, 1);
  assert.match(ranked[0].text, /అపాయింట్మెంట్/);
});

test('semantic retrieval falls back to lexical matches when vector search finds none', async () => {
  const originalFetch = global.fetch;
  const originalDataDir = config.dataDir;
  const originalApiKey = config.geminiApiKey;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-lexical-fallback-'));
  global.fetch = async (_url, options) => {
    const { requests } = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({
        embeddings: requests.map((request) => {
          const values = Array(rag._test.EMBEDDING_DIMENSIONS).fill(0);
          values[request.taskType === 'QUESTION_ANSWERING' ? 1 : 0] = 1;
          return { values };
        }),
      }),
    };
  };
  config.dataDir = dataDir;
  config.geminiApiKey = 'test-gemini-key';
  rag._test.reset();
  try {
    const result = await rag.retrieve('pricing');
    assert.equal(result.mode, 'lexical');
    assert.ok(result.sources.some((source) => /pricing/i.test(source.title)));
  } finally {
    global.fetch = originalFetch;
    config.dataDir = originalDataDir;
    config.geminiApiKey = originalApiKey;
    rag._test.reset();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('semantic retrieval embeds the question and persists a reusable document index', async () => {
  const originalFetch = global.fetch;
  const originalDataDir = config.dataDir;
  const originalApiKey = config.geminiApiKey;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-test-'));
  let documentEmbeddingCalls = 0;
  global.fetch = async (url, options) => {
    assert.match(url, /gemini-embedding-001:batchEmbedContents$/);
    assert.equal(options.headers['x-goog-api-key'], 'test-gemini-key');
    const body = JSON.parse(options.body);
    const requests = body.requests;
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
  config.dataDir = dataDir;
  config.geminiApiKey = 'test-gemini-key';
  rag._test.reset();
  try {
    const first = await rag.retrieve('How is pricing determined?');
    assert.equal(first.mode, 'semantic');
    assert.ok(first.sources.some((source) => /pricing/i.test(source.title)));
    assert.equal(documentEmbeddingCalls, 1);
    assert.ok(fs.existsSync(path.join(dataDir, 'rag-index.json')));

    await rag.retrieve('What is the pricing?');
    assert.equal(documentEmbeddingCalls, 1);
  } finally {
    global.fetch = originalFetch;
    config.dataDir = originalDataDir;
    config.geminiApiKey = originalApiKey;
    rag._test.reset();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
