/**
 * Data governance (Phase 1 — Data Foundation):
 * owner-initiated export packages and confirmed erasure, with append-only audit proof.
 */
const { randomBytes } = require('crypto');
const mongo = require('./mongo');
const records = require('./records');
const customers = require('./customers');
const activities = require('./activities');
const { redactSensitiveText } = require('../utils/privacy');
const { maskPhone } = require('../utils/format');
const { logger } = require('../utils/logger');

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function createId(prefix) {
  return `${prefix}-${randomBytes(6).toString('hex').toUpperCase()}`;
}

async function queryRows(name, filter, sort, limit) {
  try {
    const collection = await mongo.collection(name);
    if (typeof collection?.find !== 'function') return [];
    return await collection.find(filter).sort(sort).limit(limit).toArray();
  } catch {
    return [];
  }
}

async function createExportRequest(phone, { requestedBy = 'owner_dashboard' } = {}) {
  requireMongo();
  const normalized = customers.normalizePhone(phone);
  if (!normalized) throw new Error('Invalid phone');
  const profile = await customers.getCustomer360(normalized);
  if (!profile) throw new Error('CUSTOMER_NOT_FOUND');
  const conversation = await queryRows('conversation_messages', { phone: normalized }, { created_at: -1 }, 50);
  const now = new Date();
  const record = {
    _id: createId('EXPREQ'),
    kind: 'export',
    phone: normalized,
    masked_phone: maskPhone(normalized),
    requested_by: String(requestedBy).slice(0, 80),
    status: 'ready',
    payload: { ...profile, conversation_messages: conversation },
    created_at: now,
    completed_at: now,
    updated_at: now,
  };
  await (await mongo.collection('data_export_requests')).insertOne(record);
  await records.logAudit('data_export_created', { masked_phone: maskPhone(normalized), request_id: record._id });
  await activities.logActivity({
    phone: normalized,
    type: 'data_exported',
    summary: 'Customer data export generated',
    source: 'governance',
    refId: record._id,
    actor: String(requestedBy).slice(0, 80),
  }).catch(() => {});
  return record;
}

async function getExportRequest(id) {
  requireMongo();
  return (await mongo.collection('data_export_requests')).findOne({ _id: String(id) });
}

async function createDeletionRequest(phone, { confirm = false, requestedBy = 'owner_dashboard', reason = '' } = {}) {
  requireMongo();
  if (confirm !== true) {
    const err = new Error('DELETION_CONFIRMATION_REQUIRED');
    err.status = 400;
    throw err;
  }
  const normalized = customers.normalizePhone(phone);
  if (!normalized) throw new Error('Invalid phone');
  const masked = maskPhone(normalized);
  const now = new Date();
  const request = {
    _id: createId('DELREQ'),
    kind: 'deletion',
    phone: normalized,
    masked_phone: masked,
    requested_by: String(requestedBy).slice(0, 80),
    reason: redactSensitiveText(reason).trim().slice(0, 200),
    status: 'pending',
    deleted_count: 0,
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('data_deletion_requests')).insertOne(request);
  try {
    const legacyDeleted = await records.deleteUserData(normalized);
    const extraResults = await mongo.transaction(async (database, session) => {
      return Promise.all([
        database.collection('customers').deleteOne({ _id: normalized }, { session }),
        database.collection('whatsapp_contacts').deleteOne({ phone: normalized }, { session }),
        database.collection('customer_notes').deleteMany({ phone: normalized }, { session }),
        database.collection('customer_activities').deleteMany({ phone: normalized }, { session }),
        database.collection('consent_records').updateMany(
          { phone: normalized },
          { $set: { phone: masked, anonymized: true, updated_at: new Date() } },
          { session },
        ),
        database.collection('data_export_requests').updateMany(
          { phone: normalized },
          { $set: { status: 'purged', masked_phone: masked, updated_at: new Date() }, $unset: { phone: '', payload: '' } },
          { session },
        ),
      ]);
    });
    const extraDeleted = extraResults.slice(0, 4).reduce((sum, r) => sum + Number(r.deletedCount || 0), 0);
    // Phase 3 — best-effort AI memory erasure and decision anonymization (kept outside
    // the legacy transaction so older deployments/mocks remain compatible).
    try {
      await require('./memory-manager.service').forgetAllForPhone(normalized, { actor: 'data_deletion_request' });
      await (await mongo.collection('ai_decisions')).updateMany(
        { phone: normalized },
        { $set: { phone: masked, masked_phone: masked, summary: '', reason: '', reply: '', evidence: [], expected_benefit: '' } },
      );
    } catch (err) {
      logger.warn({ err: err.name }, 'governance.ai_data_erasure_failed');
    }
    const deletedCount = Number(legacyDeleted || 0) + extraDeleted;
    await (await mongo.collection('data_deletion_requests')).updateOne(
      { _id: request._id },
      { $set: { status: 'completed', deleted_count: deletedCount, completed_at: new Date(), updated_at: new Date() } },
    );
    await records.logAudit('data_deletion_completed', { masked_phone: masked, request_id: request._id, deleted_count: deletedCount });
    return { ...request, status: 'completed', deleted_count: deletedCount };
  } catch (err) {
    await (await mongo.collection('data_deletion_requests')).updateOne(
      { _id: request._id },
      { $set: { status: 'failed', error: String(err.message).slice(0, 200), updated_at: new Date() } },
    ).catch(() => {});
    throw err;
  }
}

async function listDataRequests({ status = '', limit = 50 } = {}) {
  requireMongo();
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(100, Math.floor(Number(limit))) : 50;
  const filter = status ? { status } : {};
  const [exports, deletions] = await Promise.all([
    (await mongo.collection('data_export_requests')).find(filter, { projection: { payload: 0 } }).sort({ created_at: -1 }).limit(max).toArray(),
    (await mongo.collection('data_deletion_requests')).find(filter).sort({ created_at: -1 }).limit(max).toArray(),
  ]);
  const safeExports = exports.map(({ payload, ...rest }) => rest);
  return [...safeExports, ...deletions]
    .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
    .slice(0, max);
}

module.exports = { createExportRequest, getExportRequest, createDeletionRequest, listDataRequests };
