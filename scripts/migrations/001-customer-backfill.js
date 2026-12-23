#!/usr/bin/env node
/**
 * Phase 1 migration: backfill canonical `customers` from `whatsapp_contacts`.
 * Idempotent, additive; never deletes or overwrites existing contact records.
 * Usage: node scripts/migrations/001-customer-backfill.js [--dry-run]
 */
require('dotenv').config();
const mongo = require('../../src/services/mongo');
const customers = require('../../src/services/customers');

const BATCH_SIZE = 500;

async function run({ dryRun = false } = {}) {
  if (!mongo.isEnabled()) throw new Error('MONGODB_URI is required for migrations; local fallback is not supported');
  await mongo.connect();
  try {
    const contacts = await mongo.collection('whatsapp_contacts');
    let offset = 0;
    let scanned = 0;
    let created = 0;
    let updated = 0;
    let skipped = 0;
    let hasMore = true;
    while (hasMore) {
      const batch = await contacts.find({}).sort({ _id: 1 }).skip(offset).limit(BATCH_SIZE).toArray();
      hasMore = batch.length === BATCH_SIZE;
      offset += batch.length;
      for (const contact of batch) {
        scanned += 1;
        const phone = customers.normalizePhone(contact.phone || contact._id);
        if (!phone) { skipped += 1; continue; }
        if (dryRun) { created += 1; continue; }
        const existed = await customers.getCustomer(phone);
        await customers.syncFromContact(contact);
        if (existed) updated += 1; else created += 1;
      }
    }
    return { migration: '001-customer-backfill', dryRun, scanned, created, updated, skipped };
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
