#!/usr/bin/env node
/**
 * Phase 1 migration: backfill `customer_activities` from legacy bookings/messages.
 * Deterministic idempotency keys make repeated runs safe; no existing records are changed.
 * Usage: node scripts/migrations/002-activity-backfill.js [--dry-run]
 */
require('dotenv').config();
const mongo = require('../../src/services/mongo');
const activities = require('../../src/services/activities');

const BATCH_SIZE = 500;
const MAX_ROWS_PER_SOURCE = 10000;

async function scan(collectionName) {
  const collection = await mongo.collection(collectionName);
  const rows = [];
  let offset = 0;
  while (rows.length < MAX_ROWS_PER_SOURCE) {
    const batch = await collection.find({}).sort({ _id: 1 }).skip(offset).limit(BATCH_SIZE).toArray();
    rows.push(...batch);
    if (batch.length < BATCH_SIZE) break;
    offset += BATCH_SIZE;
  }
  return rows;
}

async function run({ dryRun = false } = {}) {
  if (!mongo.isEnabled()) throw new Error('MONGODB_URI is required for migrations; local fallback is not supported');
  await mongo.connect();
  try {
    const [bookings, messages] = await Promise.all([scan('bookings'), scan('messages')]);
    let created = 0;
    let skipped = 0;
    const entries = [];
    for (const row of bookings) {
      const phone = activities.normalizePhone(row.phone);
      if (!phone) { skipped += 1; continue; }
      entries.push({
        phone,
        type: row.status === 'confirmed' ? 'booking_confirmed' : row.status === 'cancelled' ? 'booking_cancelled' : 'booking_created',
        summary: `Appointment ${row.status || 'requested'}: ${row.service || ''} ${row.preferred_date_time || ''}`.trim(),
        source: 'bookings',
        refId: row._id,
        idempotencyKey: `legacy:booking:${row._id}`,
        createdAt: row.created_at,
      });
    }
    for (const row of messages) {
      const phone = activities.normalizePhone(row.phone);
      if (!phone) { skipped += 1; continue; }
      entries.push({
        phone,
        type: 'message_in',
        summary: String(row.text || 'Incoming WhatsApp message').slice(0, 300),
        source: 'messages',
        refId: row._id,
        idempotencyKey: `legacy:message:${row._id}`,
        createdAt: row.createdAt || row.created_at,
      });
    }
    for (const entry of entries) {
      if (dryRun) { created += 1; continue; }
      await activities.logActivity(entry);
      created += 1;
    }
    return { migration: '002-activity-backfill', dryRun, scanned: created, created, skipped };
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
