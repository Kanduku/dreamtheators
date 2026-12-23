#!/usr/bin/env node
/**
 * Phase 2 migration: install 12 starter workflow templates as DRAFTS.
 * Idempotent; never activates a workflow or overwrites existing definitions.
 * Usage: node scripts/migrations/003-workflow-templates.js [--dry-run]
 */
require('dotenv').config();
const mongo = require('../../src/services/mongo');
const engine = require('../../src/services/workflow-engine.service');
const { TEMPLATES } = require('../../src/data/workflow-templates');

async function run({ dryRun = false } = {}) {
  if (!mongo.isEnabled()) throw new Error('MONGODB_URI is required for migrations; local fallback is not supported');
  await mongo.connect();
  try {
    if (dryRun) return { migration: '003-workflow-templates', dryRun, total: TEMPLATES.length, templates: TEMPLATES.map((t) => ({ _id: t._id, name: t.name, status: 'draft' })) };
    return { migration: '003-workflow-templates', dryRun, ...(await engine.installTemplates()) };
  } finally {
    await mongo.close();
  }
}

if (require.main === module) {
  run({ dryRun: process.argv.includes('--dry-run') })
    .then((summary) => console.log(JSON.stringify(summary, null, 2)))
    .catch((err) => { console.error('[migration] failed:', err.message); process.exitCode = 1; });
}

module.exports = { run };
