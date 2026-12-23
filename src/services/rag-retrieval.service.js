/**
 * Hybrid RAG 2.0 retrieval (Phase 3 — AI Intelligence).
 * Versioned, permission-filtered `rag_documents` with keyword + Gemini vector scoring,
 * reranking, deduplication, stale-document detection, and retrieval evaluation metrics.
 */
const { createHash, randomBytes } = require('crypto');
const { z } = require('zod');
const config = require('../config');
const mongo = require('./mongo');
const rag = require('./rag');
const { redactSensitiveText } = require('../utils/privacy');
const { logger } = require('../utils/logger');

const IngestSchema = z.object({
  source: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(160),
  content: z.string().trim().min(1).max(20000),
  category: z.string().trim().min(1).max(60).default('general'),
  visibility: z.enum(['private_owner', 'customer_accessible']).default('private_owner'),
  version: z.number().int().min(1).max(10000).default(1),
  status: z.enum(['approved', 'draft', 'stale', 'revoked']).default('approved'),
  tags: z.array(z.string().trim().min(1).max(40)).max(15).default([]),
});

const CHUNK_CHARS = 700;
const CHUNK_OVERLAP = 100;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were',
  'you', 'your', 'our', 'can', 'will', 'have', 'has', 'had', 'what', 'when',
  'where', 'how', 'who', 'which', 'into', 'about', 'please', 'need', 'want',
  'the', 'a', 'an', 'to', 'of', 'in', 'on', 'at', 'is', 'it', 'be', 'do',
]);

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function clean(value, max = 600) {
  return redactSensitiveText(String(value ?? '')).trim().slice(0, max);
}

function chunkText(text, size = CHUNK_CHARS, overlap = CHUNK_OVERLAP) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const chunks = [];
  let start = 0;
  while (start < words.length && chunks.length < 40) {
    const end = Math.min(words.length, start + Math.max(20, Math.round(size / 6)));
    chunks.push(words.slice(start, end).join(' '));
    if (end >= words.length) break;
    start = Math.max(start + 1, end - Math.max(5, Math.round(overlap / 6)));
  }
  return chunks;
}

function tokenize(text) {
  return new Set(String(text || '').toLowerCase().match(/[a-z0-9\u0C00-\u0C7F\u0900-\u097F]{3,}/g)
    .filter((token) => !STOP_WORDS.has(token)) || []);
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (!normA || !normB) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function lexicalScore(queryTokens, docTokens, normalizedQuery, text) {
  if (!queryTokens.size || !docTokens.size) return 0;
  let shared = 0;
  for (const token of queryTokens) if (docTokens.has(token)) shared += 1;
  const overlap = shared / Math.sqrt(queryTokens.size * docTokens.size);
  const phrase = normalizedQuery.length >= 6 && text.toLowerCase().includes(normalizedQuery) ? 0.25 : 0;
  return Math.min(1, overlap + phrase);
}

async function embed(texts, taskType) {
  if (!config.aiEnabled || !config.geminiApiKey) return null;
  try {
    const vectors = await rag.embedTexts(texts, taskType);
    return Array.isArray(vectors) && vectors.length === texts.length ? vectors : null;
  } catch (err) {
    logger.warn({ err: err.name }, 'rag_retrieval.embedding_failed');
    return null;
  }
}

function docId(source, version, index, title = '') {
  const hash = createHash('sha1').update(`${source}::${version}::${index}::${title}`).digest('hex').slice(0, 12).toUpperCase();
  return `RAG-${hash}`;
}

async function ingest(input = {}) {
  requireMongo();
  const parsed = IngestSchema.safeParse(input);
  if (!parsed.success) {
    const err = new Error('INVALID_KNOWLEDGE_DOCUMENT');
    err.status = 400;
    err.details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw err;
  }
  const doc = parsed.data;
  const chunks = chunkText(clean(doc.content, 20000));
  const vectors = await embed(chunks, 'RETRIEVAL_DOCUMENT');
  const now = new Date();
  const collection = await mongo.collection('rag_documents');
  const stored = [];

  for (let index = 0; index < chunks.length; index += 1) {
    const text = chunks[index];
    const record = {
      _id: docId(doc.source, doc.version, index, doc.title),
      source: doc.source,
      source_version: doc.version,
      chunk_index: index,
      title: clean(doc.title, 160),
      text,
      tokens: [...tokenize(text)],
      vector: vectors ? vectors[index] : null,
      category: doc.category,
      visibility: doc.visibility,
      status: doc.status,
      tags: doc.tags.map((tag) => clean(tag, 40)),
      created_at: now,
      updated_at: now,
    };
    await collection.updateOne(
      { _id: record._id },
      { $set: record, $setOnInsert: { created_at: now } },
      { upsert: true },
    );
    stored.push(record);
  }

  if (doc.status === 'approved') {
    await collection.updateMany(
      { source: doc.source, source_version: { $lt: doc.version }, status: 'approved' },
      { $set: { status: 'stale', updated_at: now } },
    );
  }
  return { source: doc.source, version: doc.version, chunks: stored.length, documents: stored };
}

async function staleDocuments({ source = '' } = {}) {
  requireMongo();
  const all = await (await mongo.collection('rag_documents')).find({}).toArray();
  const maxBySource = new Map();
  for (const row of all) {
    if (row.status !== 'approved') continue;
    maxBySource.set(row.source, Math.max(maxBySource.get(row.source) || 0, Number(row.source_version) || 1));
  }
  return all.filter((row) => {
    if (source && row.source !== source) return false;
    if (row.status === 'stale' || row.status === 'revoked') return true;
    return row.status === 'approved' && (Number(row.source_version) || 1) < (maxBySource.get(row.source) || 1);
  });
}

async function markStale(id) {
  requireMongo();
  const result = await (await mongo.collection('rag_documents')).updateOne(
    { _id: String(id) },
    { $set: { status: 'stale', updated_at: new Date() } },
  );
  return result.matchedCount > 0;
}

async function listDocuments({ status = '', category = '', includeText = false, limit = 50 } = {}) {
  requireMongo();
  const rows = await (await mongo.collection('rag_documents')).find({}).sort({ updated_at: -1 }).toArray();
  const filtered = rows.filter((row) => {
    if (status && row.status !== status) return false;
    if (category && row.category !== category) return false;
    return true;
  }).slice(0, Math.min(200, Math.max(1, Number(limit) || 50)));
  return includeText ? filtered : filtered.map(({ text, vector, tokens, ...rest }) => rest);
}

async function evaluateRetrieval(entry) {
  const id = `EVAL-${randomBytes(5).toString('hex').toUpperCase()}`;
  const record = {
    _id: id,
    kind: 'rag_retrieval',
    audience: entry.audience,
    category: entry.category || '',
    query_redacted: clean(entry.query, 160),
    mode: entry.mode,
    result_count: entry.sources.length,
    sources: entry.sources,
    ms: entry.ms,
    created_at: new Date(),
  };
  try {
    await (await mongo.collection('ai_evaluations')).insertOne(record);
  } catch (err) {
    logger.warn({ err: err.name }, 'rag_retrieval.evaluation_failed');
  }
  return id;
}

async function retrieve({ query, audience = 'owner', category = '', limit = 5, minScore = 0.15 } = {}) {
  requireMongo();
  const safeQuery = clean(query, 600);
  if (!safeQuery) return { context: '', sources: [], mode: 'empty', evaluation_id: null };
  const started = Date.now();
  const filter = { status: 'approved', visibility: audience === 'customer' ? 'customer_accessible' : { $in: ['private_owner', 'customer_accessible'] } };
  if (category) filter.category = category;
  const documents = await (await mongo.collection('rag_documents')).find(filter).toArray();
  const queryTokens = tokenize(safeQuery);
  const normalizedQuery = safeQuery.toLowerCase().replace(/\s+/g, ' ').trim();
  const queryVectors = await embed([safeQuery], 'RETRIEVAL_QUERY');
  const queryVector = queryVectors?.[0] || null;

  const scored = documents.map((doc) => {
    const lexical = lexicalScore(queryTokens, tokenize(`${doc.title} ${doc.text}`), normalizedQuery, doc.text);
    const vector = queryVector ? Math.max(0, cosine(queryVector, doc.vector)) : 0;
    const score = queryVector ? 0.55 * lexical + 0.45 * vector : lexical;
    return { doc, lexical, vector, score };
  });

  scored.sort((a, b) => b.score - a.score || String(a.doc._id).localeCompare(String(b.doc._id)));
  const seen = new Set();
  const selected = [];
  for (const item of scored) {
    if (item.score < minScore) continue;
    const key = `${item.doc.source}:${item.doc.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(item);
    if (selected.length >= Math.min(10, Math.max(1, Number(limit) || 5))) break;
  }

  const sources = selected.map(({ doc, score, lexical, vector }) => ({
    id: doc._id,
    source: doc.source,
    title: doc.title,
    version: doc.source_version,
    category: doc.category,
    score: Number(score.toFixed(4)),
    lexical: Number(lexical.toFixed(4)),
    vector: Number(vector.toFixed(4)),
  }));
  const mode = queryVector ? 'hybrid' : 'lexical';
  const context = selected.map(({ doc }, index) => `[${index + 1}] ${doc.title} (${doc.source}):\n${doc.text}`)
    .join('\n\n').slice(0, 3800);
  const evaluation_id = await evaluateRetrieval({ query: safeQuery, audience, category, mode, sources, ms: Date.now() - started });
  return { context, sources, mode, evaluation_id };
}

module.exports = {
  IngestSchema, chunkText, tokenize, cosine,
  ingest, retrieve, staleDocuments, markStale, listDocuments, evaluateRetrieval,
};
