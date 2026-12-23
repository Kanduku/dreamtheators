const config = require('../config');

const COLLECTIONS = new Set([
  'messages', 'sessions', 'conversation_memory', 'rag_index',
  'webhook_events', 'dedupe_keys', 'inbound_messages', 'outbound_messages', 'followups',
  'unanswered_questions', 'approved_knowledge', 'reply_feedback', 'nlu_review_cases',
  'sender_locks', 'webhook_sequences', 'saved_items', 'user_preferences',
  'conversation_messages', 'orders', 'bookings', 'human_handoffs', 'admin_expenses', 'admin_reminders',
  'owner_schedule', 'whatsapp_contacts', 'whatsapp_campaigns', 'scheduled_messages', 'audit_logs', 'message_templates',
  // Phase 1 — Data Foundation
  'customers', 'customer_notes', 'customer_activities', 'consent_records',
  'data_export_requests', 'data_deletion_requests', 'system_settings',
  // Phase 2 — Event & Automation Foundation
  'business_events', 'outbox_events', 'dead_letter_events',
  'workflows', 'workflow_versions', 'workflow_runs', 'workflow_executions', 'automation_approvals',
  // Phase 3 — AI Intelligence
  'ai_memory', 'rag_documents', 'ai_decisions', 'ai_action_logs', 'ai_evaluations',
  // Phase 4 — Dashboard Upgrade
  'team_members',
]);
let client = null;
let database = null;
let connectionPromise = null;

function isEnabled() {
  return Boolean(config.mongoUri);
}

function connectionErrorDetails(err) {
  const redactUri = (message) => String(message || '').replace(
    /mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi,
    '[redacted MongoDB URI]',
  );
  const details = {
    name: err?.name || 'Error',
    code: err?.code,
    message: redactUri(err?.message || err),
  };
  if (err?.cause) {
    details.cause = {
      name: err.cause.name,
      code: err.cause.code,
      message: redactUri(err.cause.message),
    };
  }
  if (err?.reason?.servers instanceof Map) {
    details.servers = Array.from(err.reason.servers, ([address, server]) => ({
      address,
      type: server.type,
      error: server.error ? {
        name: server.error.name,
        code: server.error.code,
        message: redactUri(server.error.message),
      } : undefined,
    }));
  }
  return details;
}

async function connect() {
  if (!isEnabled()) throw new Error('MONGODB_URI is not configured');
  if (database) return database;
  if (connectionPromise) return connectionPromise;

  connectionPromise = (async () => {
    const { MongoClient } = require('mongodb');
    const nextClient = new MongoClient(config.mongoUri, {
      maxPoolSize: 10,
      minPoolSize: 0,
      serverSelectionTimeoutMS: 8000,
      connectTimeoutMS: 8000,
    });
    try {
      await nextClient.connect();
      const nextDatabase = nextClient.db(config.mongoDatabase);
      await Promise.all([
        nextDatabase.collection('messages').createIndex({ createdAt: -1 }),
        nextDatabase.collection('messages').createIndex({ phone: 1, createdAt: -1 }),
        nextDatabase.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
        nextDatabase.collection('conversation_memory').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
        nextDatabase.collection('rag_index').createIndex({ updatedAt: -1 }),
        nextDatabase.collection('webhook_events').createIndex({ status: 1, next_run_at: 1, sequence: 1 }),
        nextDatabase.collection('webhook_events').createIndex({ sender: 1, sequence: 1, status: 1 }),
        nextDatabase.collection('dedupe_keys').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
        nextDatabase.collection('outbound_messages').createIndex({ wa_message_id: 1 }, { sparse: true, unique: true }),
        nextDatabase.collection('outbound_messages').createIndex({ created_at: -1 }),
        nextDatabase.collection('followups').createIndex({ status: 1, due_at: 1 }),
        nextDatabase.collection('sender_locks').createIndex({ lease_until: 1 }, { expireAfterSeconds: 0 }),
        nextDatabase.collection('unanswered_questions').createIndex({ status: 1, created_at: -1 }),
        nextDatabase.collection('nlu_review_cases').createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }),
        nextDatabase.collection('nlu_review_cases').createIndex({ status: 1, created_at: 1 }),
        nextDatabase.collection('approved_knowledge').createIndex({ normalized_question: 1 }, { unique: true }),
        nextDatabase.collection('saved_items').createIndex({ phone: 1, kind: 1, status: 1, created_at: -1 }),
        nextDatabase.collection('conversation_messages').createIndex({ phone: 1, created_at: -1 }),
        nextDatabase.collection('conversation_messages').createIndex({ message_id: 1 }, { unique: true, sparse: true }),
        nextDatabase.collection('conversation_messages').createIndex(
          { created_at: 1 },
          { expireAfterSeconds: Math.max(1, Number(config.messageRetentionDays) || 30) * 24 * 60 * 60 },
        ),
        nextDatabase.collection('orders').createIndex({ customer_phone: 1, order_id: 1 }),
        nextDatabase.collection('orders').createIndex({ phone: 1, order_id: 1 }),
        nextDatabase.collection('bookings').createIndex({ phone: 1, status: 1, created_at: -1 }),
        nextDatabase.collection('human_handoffs').createIndex({ status: 1, updated_at: -1 }),
        nextDatabase.collection('admin_expenses').createIndex({ owner_phone: 1, created_at: -1 }),
        nextDatabase.collection('admin_reminders').createIndex({ status: 1, due_at: 1 }),
        nextDatabase.collection('admin_reminders').createIndex({ owner_phone: 1, due_at: 1, status: 1 }),
        nextDatabase.collection('whatsapp_contacts').createIndex({ phone: 1 }, { unique: true }),
        nextDatabase.collection('whatsapp_campaigns').createIndex({ status: 1, scheduled_at: 1 }),
        nextDatabase.collection('whatsapp_contacts').createIndex({ opted_in: 1, created_at: -1 }),
        nextDatabase.collection('scheduled_messages').createIndex({ status: 1, send_at: 1 }),
        nextDatabase.collection('scheduled_messages').createIndex({ owner_phone: 1, send_at: -1 }),
        nextDatabase.collection('audit_logs').createIndex({ created_at: -1 }),
        nextDatabase.collection('message_templates').createIndex({ name: 1 }, { unique: true }),
        // Phase 1 — Data Foundation
        nextDatabase.collection('customers').createIndex({ phone: 1 }, { unique: true }),
        nextDatabase.collection('customers').createIndex({ status: 1, last_seen_at: -1 }),
        nextDatabase.collection('customers').createIndex({ opted_in: 1, created_at: -1 }),
        nextDatabase.collection('customers').createIndex({ tags: 1 }),
        nextDatabase.collection('customer_notes').createIndex({ phone: 1, created_at: -1 }),
        nextDatabase.collection('customer_activities').createIndex({ phone: 1, created_at: -1 }),
        nextDatabase.collection('customer_activities').createIndex({ type: 1, created_at: -1 }),
        nextDatabase.collection('customer_activities').createIndex({ idempotency_key: 1 }, { unique: true, sparse: true }),
        nextDatabase.collection('consent_records').createIndex({ phone: 1, created_at: -1 }),
        nextDatabase.collection('data_export_requests').createIndex({ status: 1, created_at: -1 }),
        nextDatabase.collection('data_export_requests').createIndex({ phone: 1, created_at: -1 }),
        nextDatabase.collection('data_deletion_requests').createIndex({ status: 1, created_at: -1 }),
        nextDatabase.collection('data_deletion_requests').createIndex({ phone: 1, created_at: -1 }),
        // Phase 2 — Event & Automation Foundation
        nextDatabase.collection('business_events').createIndex({ name: 1, created_at: -1 }),
        nextDatabase.collection('business_events').createIndex({ correlation_id: 1 }),
        nextDatabase.collection('outbox_events').createIndex({ status: 1, next_run_at: 1, created_at: 1 }),
        nextDatabase.collection('outbox_events').createIndex({ status: 1, processing_at: 1 }),
        nextDatabase.collection('dead_letter_events').createIndex({ created_at: -1 }),
        nextDatabase.collection('workflows').createIndex({ status: 1, updated_at: -1 }),
        nextDatabase.collection('workflows').createIndex({ 'trigger.type': 1, 'trigger.event': 1 }),
        nextDatabase.collection('workflow_versions').createIndex({ workflow_id: 1, version: 1 }, { unique: true }),
        nextDatabase.collection('workflow_runs').createIndex({ status: 1, updated_at: -1 }),
        nextDatabase.collection('workflow_runs').createIndex({ workflow_id: 1, started_at: -1 }),
        nextDatabase.collection('workflow_runs').createIndex({ source_event_id: 1 }, { sparse: true }),
        nextDatabase.collection('workflow_executions').createIndex({ run_id: 1, started_at: 1 }),
        nextDatabase.collection('workflow_executions').createIndex({ idempotency_key: 1 }, { unique: true, sparse: true }),
        nextDatabase.collection('automation_approvals').createIndex({ status: 1, expires_at: 1 }),
        nextDatabase.collection('automation_approvals').createIndex({ run_id: 1 }),
        // Phase 3 — AI Intelligence
        nextDatabase.collection('ai_memory').createIndex({ phone: 1, layer: 1, status: 1, updated_at: -1 }),
        nextDatabase.collection('ai_memory').createIndex({ visibility: 1, status: 1 }),
        nextDatabase.collection('rag_documents').createIndex({ status: 1, category: 1, visibility: 1 }),
        nextDatabase.collection('rag_documents').createIndex({ source: 1, version: 1 }, { unique: true }),
        nextDatabase.collection('ai_decisions').createIndex({ created_at: -1 }),
        nextDatabase.collection('ai_decisions').createIndex({ phone: 1, created_at: -1 }, { sparse: true }),
        nextDatabase.collection('ai_action_logs').createIndex({ decision_id: 1, created_at: 1 }),
        nextDatabase.collection('ai_evaluations').createIndex({ created_at: -1 }),
        // Phase 4 — Dashboard Upgrade
        nextDatabase.collection('team_members').createIndex({ role: 1, active: 1 }),
      ]);
      await nextDatabase.command({ ping: 1 });
      client = nextClient;
      database = nextDatabase;
      return database;
    } catch (err) {
      await nextClient.close().catch(() => {});
      throw err;
    }
  })().catch((err) => {
    connectionPromise = null;
    throw err;
  });

  return connectionPromise;
}

async function collection(name) {
  if (!COLLECTIONS.has(name)) throw new Error('Unknown MongoDB collection');
  const connected = await connect();
  return connected.collection(name);
}

async function transaction(callback) {
  const connected = await connect();
  const session = client.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await callback(connected, session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

async function ping() {
  const connected = await connect();
  return connected.command({ ping: 1 });
}

async function close() {
  if (client) await client.close();
  client = null;
  database = null;
  connectionPromise = null;
}

module.exports = { isEnabled, connect, collection, transaction, ping, close, connectionErrorDetails };
