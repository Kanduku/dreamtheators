const config = require('../../src/config');
const mongo = require('../../src/services/mongo');

const ALL_COLLECTIONS = [
  // Legacy
  'whatsapp_contacts', 'messages', 'bookings', 'orders', 'saved_items',
  'user_preferences', 'human_handoffs', 'conversation_messages',
  'unanswered_questions', 'approved_knowledge', 'nlu_review_cases', 'conversation_memory',
  'sessions', 'followups', 'webhook_events', 'inbound_messages', 'outbound_messages',
  'reply_feedback', 'admin_expenses', 'admin_reminders', 'audit_logs',
  'owner_schedule', 'message_templates', 'scheduled_messages',
  // Phase 1
  'customers', 'customer_notes', 'customer_activities', 'consent_records',
  'data_export_requests', 'data_deletion_requests', 'system_settings',
  // Phase 2
  'business_events', 'outbox_events', 'dead_letter_events',
  'workflows', 'workflow_versions', 'workflow_runs', 'workflow_executions', 'automation_approvals',
  // Phase 3
  'ai_memory', 'rag_documents', 'ai_decisions', 'ai_action_logs', 'ai_evaluations',
  // Phase 4
  'team_members',
];

function matches(document, filter) {
  if (!filter || !Object.keys(filter).length) return true;
  if (filter.$and && !filter.$and.every((item) => matches(document, item))) return false;
  if (filter.$or && !filter.$or.some((item) => matches(document, item))) return false;
  return Object.entries(filter).every(([key, value]) => {
    if (key.startsWith('$')) return true;
    const current = key.includes('.')
      ? key.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), document)
      : document[key];
    if (value instanceof RegExp) return value.test(String(current ?? ''));
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (value.$in) return value.$in.includes(current);
      if (value.$ne !== undefined) return current !== value.$ne;
      if (value.$exists !== undefined) return (current !== undefined) === value.$exists;
      if (value.$gte !== undefined && !(new Date(current) >= new Date(value.$gte))) return false;
      if (value.$lte !== undefined && !(new Date(current) <= new Date(value.$lte))) return false;
      if (value.$lt !== undefined && !(new Date(current) < new Date(value.$lt))) return false;
      if (value.$gt !== undefined && !(new Date(current) > new Date(value.$gt))) return false;
      return true;
    }
    return Array.isArray(current) && typeof value === 'string' ? current.includes(value) : current === value;
  });
}

function applyUpdate(row, update) {
  for (const [key, value] of Object.entries(update.$set || {})) setPath(row, key, structuredClone(value));
  for (const [key, value] of Object.entries(update.$setOnInsert || {})) {
    if (getPath(row, key) === undefined) setPath(row, key, structuredClone(value));
  }
  for (const [key, value] of Object.entries(update.$unset || {})) deletePath(row, key);
  for (const [key, value] of Object.entries(update.$inc || {})) {
    setPath(row, key, Number(getPath(row, key) || 0) + Number(value));
  }
  for (const [key, value] of Object.entries(update.$push || {})) {
    row[key] ||= [];
    row[key].push(structuredClone(value));
  }
  for (const [key, value] of Object.entries(update.$addToSet || {})) {
    row[key] ||= [];
    if (!row[key].includes(value)) row[key].push(value);
  }
}

function getPath(row, key) {
  return String(key).split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), row);
}

function setPath(row, key, value) {
  const parts = String(key).split('.');
  let cursor = row;
  for (const part of parts.slice(0, -1)) {
    cursor[part] ||= {};
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
}

function deletePath(row, key) {
  const parts = String(key).split('.');
  let cursor = row;
  for (const part of parts.slice(0, -1)) {
    cursor = cursor?.[part];
    if (!cursor) return;
  }
  delete cursor[parts[parts.length - 1]];
}

function sortRows(rows, spec) {
  const [key, direction] = Object.entries(spec || {})[0] || [];
  if (!key) return rows;
  return rows.slice().sort((a, b) => {
    const av = getPath(a, key);
    const bv = getPath(b, key);
    const an = av instanceof Date ? av.getTime() : Number(av);
    const bn = bv instanceof Date ? bv.getTime() : Number(bv);
    let comparison;
    if (!Number.isNaN(an) && !Number.isNaN(bn) && av !== undefined && bv !== undefined) {
      comparison = an - bn;
    } else {
      comparison = String(av ?? '').localeCompare(String(bv ?? ''));
    }
    return direction * comparison;
  });
}

class Collection {
  constructor(name) { this.name = name; this.rows = []; }

  async findOne(filter = {}, options = {}) {
    const found = this.rows.find((row) => matches(row, filter));
    if (!found) return null;
    if (options.projection?.payload === 0) {
      const { payload, ...rest } = found;
      return structuredClone(rest);
    }
    return structuredClone(found);
  }

  async insertOne(document) {
    const duplicateId = document._id !== undefined && this.rows.some((row) => row._id === document._id);
    const duplicateMessageId = this.name === 'conversation_messages'
      && document.message_id !== undefined
      && this.rows.some((row) => row.message_id === document.message_id);
    if (duplicateId || duplicateMessageId) {
      const err = new Error('duplicate key error');
      err.code = 11000;
      throw err;
    }
    this.rows.push(structuredClone(document));
    return { insertedId: document._id };
  }

  async updateOne(filter, update, options = {}) {
    let row = this.rows.find((document) => matches(document, filter));
    if (!row && options.upsert) {
      row = { ...structuredClone(update.$setOnInsert || {}), ...structuredClone(update.$set || {}) };
      if (filter._id !== undefined) row._id = filter._id;
      else if (filter.phone !== undefined && row.phone === undefined) row.phone = filter.phone;
      this.rows.push(row);
      applyUpdate(row, update);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: row._id };
    }
    if (!row) return { matchedCount: 0, modifiedCount: 0 };
    applyUpdate(row, update);
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async findOneAndUpdate(filter, update, options = {}) {
    let rows = this.rows.filter((document) => matches(document, filter));
    rows = sortRows(rows, options.sort);
    let row = rows[0];
    if (!row && options.upsert) {
      row = { ...structuredClone(update.$setOnInsert || {}), ...structuredClone(update.$set || {}) };
      if (filter._id !== undefined) row._id = filter._id;
      this.rows.push(row);
      applyUpdate(row, update);
      return options.returnDocument === 'after' ? { value: structuredClone(row) } : null;
    }
    if (!row) return null;
    const before = structuredClone(row);
    applyUpdate(row, update);
    return { value: structuredClone(options.returnDocument === 'after' ? row : before) };
  }

  async updateMany(filter, update) {
    let modified = 0;
    for (const row of this.rows) {
      if (matches(row, filter)) { applyUpdate(row, update); modified += 1; }
    }
    return { matchedCount: modified, modifiedCount: modified };
  }

  async deleteOne(filter) {
    const index = this.rows.findIndex((row) => matches(row, filter));
    if (index < 0) return { deletedCount: 0 };
    this.rows.splice(index, 1);
    return { deletedCount: 1 };
  }

  async deleteMany(filter) {
    const before = this.rows.length;
    this.rows = this.rows.filter((row) => !matches(row, filter));
    return { deletedCount: before - this.rows.length };
  }

  async countDocuments(filter = {}) { return this.rows.filter((row) => matches(row, filter)).length; }

  find(filter = {}, options = {}) {
    let rows = this.rows.filter((row) => matches(row, filter));
    let projectSpec = null;
    const cursor = {
      sort: (spec) => { rows = sortRows(rows, spec); return cursor; },
      skip: (count) => { rows = rows.slice(count); return cursor; },
      limit: (count) => { rows = rows.slice(0, count); return cursor; },
      project: (spec) => { projectSpec = spec; return cursor; },
      projection: (spec) => { projectSpec = spec; if (spec?.payload === 0) rows = rows.map(({ payload, ...rest }) => rest); return cursor; },
      toArray: async () => {
        let out = structuredClone(rows);
        if (projectSpec && typeof projectSpec === 'object') {
          const keys = Object.keys(projectSpec);
          const includeMode = keys.some((k) => projectSpec[k] === 1);
          if (includeMode) out = out.map((row) => { const r = {}; for (const k of keys) if (projectSpec[k] === 1 && row[k] !== undefined) r[k]=row[k]; if (projectSpec._id !== 0 && row._id !== undefined) r._id=row._id; return r; });
          else out = out.map((row) => { const r = { ...row }; for (const k of keys) if (projectSpec[k] === 0) delete r[k]; return r; });
        }
        return out;
      },
    };
    return cursor;
  }
}

function setupMongoMock({ transactionUnsupported = false, collections: initialCollections } = {}) {
  const collections = new Map((initialCollections || ALL_COLLECTIONS).map((name) => [name, new Collection(name)]));
  const previous = {
    mongoUri: config.mongoUri,
    adminDashboardToken: config.adminDashboardToken,
    isEnabled: mongo.isEnabled,
    collection: mongo.collection,
    transaction: mongo.transaction,
    connect: mongo.connect,
    close: mongo.close,
  };
  config.mongoUri = 'mongodb://mock.invalid';
  config.adminDashboardToken = 'phase2-dashboard-key-0123456789';
  mongo.isEnabled = () => true;
  mongo.collection = async (name) => {
    if (!collections.has(name)) throw new Error(`Unexpected collection ${name}`);
    return collections.get(name);
  };
  mongo.transaction = async (callback, options) => {
    if (transactionUnsupported) {
      const err = new Error('Transaction numbers are only allowed on a replica set member or mongos');
      err.code = 20;
      throw err;
    }
    return callback({ collection: (name) => collections.get(name) }, options || {});
  };
  mongo.connect = async () => ({});
  mongo.close = async () => {};
  return {
    collections,
    restore() {
      Object.assign(config, { mongoUri: previous.mongoUri, adminDashboardToken: previous.adminDashboardToken });
      Object.assign(mongo, {
        isEnabled: previous.isEnabled,
        collection: previous.collection,
        transaction: previous.transaction,
        connect: previous.connect,
        close: previous.close,
      });
    },
  };
}

module.exports = { ALL_COLLECTIONS, Collection, matches, setupMongoMock };
