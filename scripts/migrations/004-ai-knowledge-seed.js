#!/usr/bin/env node
/**
 * Phase 4 of migrations / Phase 3 AI Intelligence:
 * Seed approved customer-accessible knowledge documents from the existing
 * source-of-truth FAQ into `rag_documents`. Deterministic IDs make it idempotent;
 * never overwrites newer versions and never creates AI memory or decisions.
 * Usage: node scripts/migrations/004-ai-knowledge-seed.js [--dry-run]
 */
require('dotenv').config();
const mongo = require('../../src/services/mongo');
const ragRetrieval = require('../../src/services/rag-retrieval.service');
const { FAQ } = require('../../src/data/faq');

function seedDocuments() {
  return FAQ.map((item, index) => ({
    source: 'seed:faq',
    title: String(item.q).slice(0, 160),
    content: `${item.q}\n${item.a()}`,
    category: 'faq',
    visibility: 'customer_accessible',
    version: 1,
    status: 'approved',
    tags: ['seed', `faq-${index + 1}`],
  }));
}

async function run({ dryRun = false } = {}) {
  if (!mongo.isEnabled()) throw new Error('MONGODB_URI is required for migrations; local fallback is not supported');
  await mongo.connect();
  try {
    const documents = seedDocuments();
    if (dryRun) {
      return { migration: '004-ai-knowledge-seed', dryRun, total: documents.length, documents: documents.map((d) => ({ source: d.source, title: d.title })) };
    }
    let chunks = 0;
    for (const doc of documents) {
      chunks += (await ragRetrieval.ingest(doc)).chunks;
    }
    return { migration: '004-ai-knowledge-seed', dryRun, total: documents.length, chunks };
  } finally {
    await mongo.close();
  }
}

if (require.main === module) {
  run({ dryRun: process.argv.includes('--dry-run') })
    .then((summary) => console.log(JSON.stringify(summary, null, 2)))
    .catch((err) => { console.error('[migration] failed:', err.message); process.exitCode = 1; });
}

module.exports = { run, seedDocuments };
