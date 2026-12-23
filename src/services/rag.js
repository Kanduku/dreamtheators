const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { PROFILE } = require('../data/content');
const { FAQ } = require('../data/faq');
const mongo = require('./mongo');
const { logger } = require('../utils/logger');
const { geminiLimiter } = require('../utils/limit');

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIMENSIONS = 768;
const CHUNK_CHARS = 900;
const CHUNK_OVERLAP = 120;
const MAX_DOCUMENTS = 250;
const MAX_KNOWLEDGE_BYTES = 500000;
const TOP_K = 4;
const MIN_SIMILARITY = 0.35;
const knowledgeDir = path.resolve(__dirname, '../../knowledge');
const cacheFile = () => path.join(config.dataDir, 'rag-index.json');

let activeIndex = null;
let activeFingerprint = '';
let indexPromise = null;

function isPlaceholder(value) {
  return !value || /(your name|your@email|your-website|yourname|example\.com|x{3,}|project one|project two|short description|developer \/ creator|usually replies within a few hours|professional personal assistant)/i.test(String(value))
    || /^india$/i.test(String(value).trim());
}

function addDocument(documents, source, title, text) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  if (!body || isPlaceholder(body)) return;
  for (const chunk of chunkText(body, CHUNK_CHARS, CHUNK_OVERLAP)) {
    documents.push({
      id: crypto.createHash('sha256').update(`${source}\n${title}\n${chunk}`).digest('hex').slice(0, 20),
      source,
      title,
      text: chunk,
    });
    if (documents.length >= MAX_DOCUMENTS) return;
  }
}

function splitLongText(text, maxChars) {
  const pieces = [];
  let rest = text;
  while (rest.length > maxChars) {
    let end = rest.lastIndexOf(' ', maxChars);
    if (end < Math.floor(maxChars * 0.6)) end = maxChars;
    pieces.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

function chunkText(text, maxChars = CHUNK_CHARS, overlap = CHUNK_OVERLAP) {
  const paragraphs = String(text || '').split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
  const chunks = [];
  let current = '';
  for (const paragraph of paragraphs) {
    for (const piece of splitLongText(paragraph, maxChars)) {
      if (current && current.length + piece.length + 1 > maxChars) {
        chunks.push(current);
        current = current.slice(-overlap);
      }
      current = current ? `${current} ${piece}` : piece;
      if (current.length >= maxChars) {
        chunks.push(current.slice(0, maxChars));
        current = current.slice(maxChars - overlap);
      }
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

function readKnowledgeFiles(dir = knowledgeDir, relative = '', collected = { documents: [], bytes: 0, files: 0 }) {
  if (collected.bytes >= MAX_KNOWLEDGE_BYTES || collected.files >= 100) return collected;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn({ err: err.message }, 'rag.knowledge_read_failed');
    return collected;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const fullPath = path.join(dir, entry.name);
    const relPath = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      readKnowledgeFiles(fullPath, relPath, collected);
    } else if (entry.isFile() && entry.name.toLowerCase() !== 'readme.md' && /\.(md|txt)$/i.test(entry.name)) {
      try {
        const stat = fs.statSync(fullPath);
        if (stat.size > MAX_KNOWLEDGE_BYTES - collected.bytes) continue;
        const text = fs.readFileSync(fullPath, 'utf8').trim();
        if (text) {
          collected.files += 1;
          collected.bytes += stat.size;
          collected.documents.push({ source: `knowledge/${relPath}`, text });
        }
      } catch (err) {
        logger.warn({ source: `knowledge/${relPath}`, err: err.message }, 'rag.knowledge_file_failed');
      }
    }
    if (collected.bytes >= MAX_KNOWLEDGE_BYTES || collected.files >= 100) break;
  }
  return collected;
}

function createDocuments() {
  const documents = [];
  for (const item of FAQ) {
    addDocument(documents, 'faq', item.q, `${item.q}\n${item.a()}`);
  }

  const profileFacts = [
    ['Owner name', PROFILE.ownerName],
    ['Owner profile', PROFILE.about],
    ['Owner role', PROFILE.role],
    ['Location', /^india$/i.test(String(PROFILE.location || '').trim())
      ? 'India (country-level only; no city or live location is specified)'
      : PROFILE.location],
    ['Availability', PROFILE.availability],
    ['Email', PROFILE.contact?.email],
    ['Phone', PROFILE.contact?.phone],
    ['Website', PROFILE.contact?.website],
  ];
  for (const [title, value] of profileFacts) {
    if (!isPlaceholder(value)) addDocument(documents, 'profile', title, `${title}: ${value}`);
  }
  for (const project of PROFILE.projects || []) {
    if (!isPlaceholder(`${project.name} ${project.desc} ${project.link}`)) {
      addDocument(documents, 'project', project.name, `${project.name}: ${project.desc} ${project.link}`.trim());
    }
  }
  for (const social of PROFILE.socials || []) {
    if (!isPlaceholder(social.value)) addDocument(documents, 'social', social.label, `${social.label}: ${social.value}`);
  }

  const knowledge = readKnowledgeFiles();
  for (const item of knowledge.documents) {
    const sections = item.text.split(/(?=^#{1,3}\s)/m).map((section) => section.trim()).filter(Boolean);
    for (const section of sections) {
      const heading = section.match(/^#{1,3}\s+(.+)$/m);
      const title = heading ? heading[1].trim() : path.basename(item.source);
      addDocument(documents, item.source, title, section.replace(/^#{1,6}\s+.+$/m, '').trim());
    }
  }
  return documents.slice(0, MAX_DOCUMENTS);
}

function fingerprint(documents) {
  const hash = crypto.createHash('sha256');
  hash.update(`${EMBEDDING_MODEL}:${EMBEDDING_DIMENSIONS}\n`);
  for (const doc of documents) hash.update(`${doc.id}:${doc.text}\n`);
  return hash.digest('hex');
}

function validVector(vector) {
  return Array.isArray(vector)
    && vector.length === EMBEDDING_DIMENSIONS
    && vector.every((value) => Number.isFinite(value));
}

function validCachedDocuments(documents) {
  return Array.isArray(documents)
    && !documents.some((doc) => !doc || typeof doc.id !== 'string' || typeof doc.text !== 'string' || !validVector(doc.vector));
}

async function loadCache(targetFingerprint) {
  if (mongo.isEnabled()) {
    const cached = await (await mongo.collection('rag_index')).findOne({ _id: 'active', fingerprint: targetFingerprint });
    if (!cached || cached.version !== 1 || !validCachedDocuments(cached.documents)) return null;
    return cached.documents;
  }
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    if (cached.version !== 1 || cached.fingerprint !== targetFingerprint || !Array.isArray(cached.documents)) return null;
    if (!validCachedDocuments(cached.documents)) return null;
    return cached.documents;
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn({ err: err.message }, 'rag.cache_read_failed');
    return null;
  }
}

async function postGeminiRequest(url, payload, signal) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.geminiApiKey },
    body: JSON.stringify(payload),
    signal,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.error?.message || data?.error?.status || response.status;
    const err = new Error(`Gemini embeddings ${response.status}: ${detail}`);
    err.status = response.status;
    throw err;
  }
  return data;
}

function postGemini(url, payload, signal) {
  return geminiLimiter(() => postGeminiRequest(url, payload, signal));
}

async function embedBatch(texts, taskType) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.aiTimeoutMs);
  try {
    const data = await postGemini(
      `https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL}:batchEmbedContents`,
      {
        requests: texts.map((text) => ({
          model: `models/${EMBEDDING_MODEL}`,
          content: { parts: [{ text }] },
          taskType,
          outputDimensionality: EMBEDDING_DIMENSIONS,
        })),
      },
      controller.signal,
    );
    const embeddings = data?.embeddings;
    if (!Array.isArray(embeddings) || embeddings.length !== texts.length) {
      throw new Error('Gemini embeddings returned an unexpected batch size');
    }
    const vectors = embeddings.map((item) => item?.values);
    if (vectors.some((vector) => !validVector(vector))) {
      throw new Error('Gemini embeddings returned an invalid vector');
    }
    return vectors;
  } finally {
    clearTimeout(timer);
  }
}

async function buildIndex(documents, targetFingerprint) {
  const indexed = [];
  for (let offset = 0; offset < documents.length; offset += 100) {
    const batch = documents.slice(offset, offset + 100);
    const vectors = await embedBatch(batch.map((doc) => doc.text), 'RETRIEVAL_DOCUMENT');
    indexed.push(...batch.map((doc, index) => ({ ...doc, vector: vectors[index] })));
  }
  try {
    if (mongo.isEnabled()) {
      await (await mongo.collection('rag_index')).replaceOne(
        { _id: 'active' },
        { _id: 'active', version: 1, fingerprint: targetFingerprint, documents: indexed, updatedAt: new Date() },
        { upsert: true },
      );
    } else {
      await fs.promises.mkdir(config.dataDir, { recursive: true });
      const target = cacheFile();
      const temp = `${target}.tmp`;
      await fs.promises.writeFile(temp, JSON.stringify({ version: 1, fingerprint: targetFingerprint, documents: indexed }), 'utf8');
      await fs.promises.rename(temp, target);
    }
  } catch (err) {
    logger.warn({ err: err.name, code: err.code }, 'rag.cache_write_failed');
  }
  return indexed;
}

async function getIndex(documents = createDocuments()) {
  const targetFingerprint = fingerprint(documents);
  if (activeIndex && activeFingerprint === targetFingerprint) return activeIndex;
  if (indexPromise) return indexPromise;
  indexPromise = (async () => {
    const cached = await loadCache(targetFingerprint);
    if (cached) return cached;
    if (!documents.length || !config.geminiApiKey) return documents.map((doc) => ({ ...doc, vector: null }));
    return buildIndex(documents, targetFingerprint);
  })();
  try {
    activeIndex = await indexPromise;
    activeFingerprint = targetFingerprint;
    return activeIndex;
  } finally {
    indexPromise = null;
  }
}

function tokenize(text) {
  return String(text || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

function lexicalRank(query, documents) {
  const stopWords = new Set(['the', 'and', 'for', 'with', 'what', 'when', 'where', 'which', 'who', 'how', 'are', 'is', 'was', 'do', 'does', 'can', 'could', 'would', 'you', 'your', 'this', 'that', 'about', 'please', 'tell', 'me']);
  const terms = [...new Set(tokenize(query).filter((term) => !stopWords.has(term) && term.length > 1))];
  if (!terms.length) return [];
  return documents.map((doc) => {
    const docTerms = new Set(tokenize(`${doc.title} ${doc.text}`));
    const matches = terms.filter((term) => docTerms.has(term) || [...docTerms].some((word) => word.length > 4 && (word.startsWith(term) || term.startsWith(word))));
    return { doc, score: matches.length / terms.length };
  }).filter((item) => item.score >= 0.25)
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_K)
    .map(({ doc, score }) => ({ ...doc, score }));
}

function cosineSimilarity(a, b) {
  if (!validVector(a) || !validVector(b)) return -1;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA && normB ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : -1;
}

function vectorRank(queryVector, documents) {
  return documents.map((doc) => ({ ...doc, score: cosineSimilarity(queryVector, doc.vector) }))
    .filter((doc) => doc.score >= MIN_SIMILARITY)
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_K);
}

async function retrieve(query) {
  const sourceDocuments = createDocuments();
  if (!sourceDocuments.length) return { context: '', sources: [], mode: 'empty' };
  let documents;
  try {
    documents = await getIndex(sourceDocuments);
  } catch (err) {
    logger.warn({ err: err.name, status: err.status, code: err.code }, 'rag.index_build_failed');
    return formatResults(lexicalRank(query, sourceDocuments), 'lexical');
  }
  if (!documents.length) return { context: '', sources: [], mode: 'empty' };
  try {
    if (config.geminiApiKey && documents.every((doc) => validVector(doc.vector))) {
      const [queryVector] = await embedBatch([`Represent this question for retrieving relevant owner and knowledge-base information: ${String(query || '').slice(0, 1200)}`], 'QUESTION_ANSWERING');
      const ranked = vectorRank(queryVector, documents);
      if (ranked.length) return formatResults(ranked, 'semantic');
      return formatResults(lexicalRank(query, documents), 'lexical');
    }
  } catch (err) {
    logger.warn({ err: err.name, status: err.status, code: err.code }, 'rag.semantic_search_failed');
  }
  return formatResults(lexicalRank(query, documents), 'lexical');
}

function formatResults(results, mode) {
  return {
    context: results.map((doc, index) => `[${index + 1}] Source: ${doc.source} — ${doc.title}\n${doc.text}`).join('\n\n'),
    sources: results.map(({ source, title, score }) => ({ source, title, score })),
    mode,
  };
}

function resetForTests() {
  activeIndex = null;
  activeFingerprint = '';
  indexPromise = null;
}

module.exports = {
  retrieve,
  embedTexts: embedBatch,
  _test: {
    createDocuments, chunkText, fingerprint, validVector, tokenize, lexicalRank,
    vectorRank, cosineSimilarity, formatResults, EMBEDDING_MODEL,
    EMBEDDING_DIMENSIONS, CHUNK_CHARS, CHUNK_OVERLAP, MIN_SIMILARITY,
    reset: resetForTests,
  },
};
