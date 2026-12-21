const { randomBytes } = require('crypto');
const mongo = require('./mongo');
const { redactSensitiveText } = require('../utils/privacy');
const { maskPhone } = require('../utils/format');

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function createId(prefix) {
  return `${prefix}-${randomBytes(4).toString('hex').toUpperCase()}`;
}

async function saveItem(phone, text, kind = 'note') {
  requireMongo();
  const content = redactSensitiveText(text).trim().slice(0, 900);
  if (!content) throw new Error('A non-empty note or task is required');
  const now = new Date();
  const record = {
    _id: createId(kind === 'task' ? 'TASK' : 'NOTE'),
    phone: String(phone),
    kind: kind === 'task' ? 'task' : 'note',
    text: content,
    status: kind === 'task' ? 'open' : 'saved',
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('saved_items')).insertOne(record);
  return record;
}

async function listItems(phone, kind, limit = 5) {
  requireMongo();
  const filter = { phone: String(phone) };
  if (kind) filter.kind = kind;
  if (kind === 'task') filter.status = 'open';
  return (await mongo.collection('saved_items'))
    .find(filter, { projection: { _id: 1, kind: 1, text: 1, status: 1, created_at: 1 } })
    .sort({ created_at: -1 })
    .limit(Math.min(10, Math.max(1, Number(limit) || 5)))
    .toArray();
}

async function findItem(phone, id) {
  requireMongo();
  return (await mongo.collection('saved_items')).findOne(
    { _id: String(id), phone: String(phone) },
    { projection: { _id: 1, kind: 1, text: 1, status: 1 } },
  );
}

async function markTaskDone(phone, id) {
  requireMongo();
  const result = await (await mongo.collection('saved_items')).updateOne(
    { _id: String(id), phone: String(phone), kind: 'task', status: 'open' },
    { $set: { status: 'done', updated_at: new Date() } },
  );
  return result.matchedCount > 0;
}

async function deleteItem(phone, id) {
  requireMongo();
  const result = await (await mongo.collection('saved_items')).deleteOne({ _id: String(id), phone: String(phone) });
  return result.deletedCount > 0;
}

async function savePreference(phone, value) {
  requireMongo();
  const preference = redactSensitiveText(value).trim().slice(0, 300);
  if (!preference) throw new Error('A non-empty preference is required');
  const now = new Date();
  await (await mongo.collection('user_preferences')).updateOne(
    { _id: String(phone) },
    { $addToSet: { preferences: preference }, $set: { updated_at: now }, $setOnInsert: { created_at: now } },
    { upsert: true },
  );
  return preference;
}

async function getPreferences(phone) {
  requireMongo();
  const record = await (await mongo.collection('user_preferences')).findOne(
    { _id: String(phone) },
    { projection: { preferences: 1 } },
  );
  return Array.isArray(record?.preferences) ? record.preferences : [];
}

async function recordConversation(phone, role, text) {
  if (!mongo.isEnabled()) return false;
  const content = redactSensitiveText(text).trim().slice(0, 900);
  if (!content) return false;
  await (await mongo.collection('conversation_messages')).insertOne({
    phone: String(phone),
    role: role === 'assistant' ? 'assistant' : 'user',
    text: content,
    created_at: new Date(),
  });
  return true;
}

async function recentConversation(phone, limit = 8) {
  requireMongo();
  return (await mongo.collection('conversation_messages'))
    .find({ phone: String(phone) }, { projection: { role: 1, text: 1, created_at: 1 } })
    .sort({ created_at: -1 })
    .limit(Math.min(12, Math.max(1, Number(limit) || 8)))
    .toArray();
}

async function findOrder(phone, id) {
  requireMongo();
  const record = await (await mongo.collection('orders')).findOne({
    $and: [
      { $or: [{ _id: String(id) }, { order_id: String(id) }] },
      { $or: [{ phone: String(phone) }, { customer_phone: String(phone) }] },
    ],
  }, { projection: { _id: 1, order_id: 1, status: 1, updated_at: 1 } });
  return record || null;
}

async function findBooking(phone, id) {
  requireMongo();
  return (await mongo.collection('bookings')).findOne(
    { _id: String(id), phone: String(phone) },
    { projection: { _id: 1, status: 1, service: 1, preferred_date_time: 1, updated_at: 1 } },
  );
}

async function getBookingById(id) {
  requireMongo();
  return (await mongo.collection('bookings')).findOne(
    { _id: String(id) },
    { projection: { _id: 1, phone: 1, name: 1, service: 1, preferred_date_time: 1, status: 1 } },
  );
}

async function setBookingStatus(id, status, allowedFrom) {
  requireMongo();
  const result = await (await mongo.collection('bookings')).updateOne(
    { _id: String(id), status: { $in: allowedFrom } },
    { $set: { status: String(status), updated_at: new Date() } },
  );
  return result.matchedCount > 0;
}

async function createBookingRequest({ id, phone, name, contact, service, preferredDateTime }) {
  requireMongo();
  const now = new Date();
  const record = {
    _id: String(id || createId('BKG')),
    phone: String(phone),
    name: redactSensitiveText(name).trim().slice(0, 80),
    contact: redactSensitiveText(contact).trim().slice(0, 120),
    service: redactSensitiveText(service).trim().slice(0, 300),
    preferred_date_time: redactSensitiveText(preferredDateTime).trim().slice(0, 300),
    status: 'pending_owner_confirmation',
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('bookings')).updateOne(
    { _id: record._id },
    { $setOnInsert: record },
    { upsert: true },
  );
  return record;
}

async function createExpense({ ownerPhone, amount, currency = null, description, spentAt = null }) {
  requireMongo();
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) throw new Error('Expense amount must be positive');
  const memo = redactSensitiveText(description).trim().slice(0, 300);
  if (!memo) throw new Error('Expense description is required');
  const code = /^[A-Z]{3}$/.test(String(currency || '').toUpperCase()) ? String(currency).toUpperCase() : null;
  const occurredAt = spentAt instanceof Date && Number.isFinite(spentAt.getTime()) ? spentAt : null;
  const now = new Date();
  const record = {
    _id: createId('EXP'),
    owner_phone: String(ownerPhone),
    amount: Math.round(numericAmount * 100) / 100,
    currency: code,
    description: memo,
    spent_at: occurredAt,
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('admin_expenses')).insertOne(record);
  return record;
}

async function listExpenses(ownerPhone, limit = 10) {
  requireMongo();
  return (await mongo.collection('admin_expenses'))
    .find({ owner_phone: String(ownerPhone) })
    .sort({ created_at: -1 })
    .limit(Math.min(50, Math.max(1, Number(limit) || 10)))
    .toArray();
}

async function createReminder({ ownerPhone, text, dueAt }) {
  requireMongo();
  const reminderText = redactSensitiveText(text).trim().slice(0, 300);
  const due = dueAt instanceof Date ? dueAt : new Date(dueAt);
  if (!reminderText) throw new Error('Reminder text is required');
  if (!Number.isFinite(due.getTime()) || due.getTime() <= Date.now()) throw new Error('Reminder time must be in the future');
  const now = new Date();
  const reminder = {
    _id: createId('REM'),
    owner_phone: String(ownerPhone),
    text: reminderText,
    due_at: due,
    status: 'pending',
    attempts: 0,
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('admin_reminders')).insertOne(reminder);
  return reminder;
}

async function listReminders(ownerPhone, limit = 10, status = 'pending') {
  requireMongo();
  return (await mongo.collection('admin_reminders'))
    .find({ owner_phone: String(ownerPhone), status })
    .sort({ due_at: 1 })
    .limit(Math.min(50, Math.max(1, Number(limit) || 10)))
    .toArray();
}

async function cancelReminder(ownerPhone, id) {
  requireMongo();
  const result = await (await mongo.collection('admin_reminders')).updateOne(
    { _id: String(id), owner_phone: String(ownerPhone), status: 'pending' },
    { $set: { status: 'cancelled', updated_at: new Date() } },
  );
  return result.matchedCount > 0;
}

async function createScheduledMessage({ ownerPhone, recipientIds, message, sendAt }) {
  requireMongo();
  const ids = Array.isArray(recipientIds) ? [...new Set(recipientIds.map((id) => String(id).replace(/\D/g, '')).filter(Boolean))] : [];
  if (!ids.length) throw new Error('At least one recipient is required');
  if (ids.length > 25) throw new Error('A maximum of 25 recipients is allowed');
  const text = redactSensitiveText(message).trim().slice(0, 1000);
  if (!text) throw new Error('Message is required');
  const due = sendAt instanceof Date ? sendAt : new Date(sendAt);
  if (!Number.isFinite(due.getTime()) || due.getTime() <= Date.now()) throw new Error('Scheduled time must be in the future');
  const now = new Date();
  const record = {
    _id: createId('SCH'),
    owner_phone: String(ownerPhone || ''),
    recipient_ids: ids,
    message: text,
    send_at: due,
    status: 'pending',
    attempts: 0,
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('scheduled_messages')).insertOne(record);
  return record;
}

async function listScheduledMessages(ownerPhone, limit = 20) {
  requireMongo();
  const filter = { status: { $in: ['pending', 'processing'] } };
  if (ownerPhone) filter.owner_phone = String(ownerPhone);
  return (await mongo.collection('scheduled_messages'))
    .find(filter)
    .sort({ send_at: 1 })
    .limit(Math.min(100, Math.max(1, Number(limit) || 20)))
    .toArray();
}

async function cancelScheduledMessage(ownerPhone, id) {
  requireMongo();
  const filter = { _id: String(id), status: { $in: ['pending', 'processing'] } };
  if (ownerPhone) filter.owner_phone = String(ownerPhone);
  const result = await (await mongo.collection('scheduled_messages')).updateOne(
    filter,
    { $set: { status: 'cancelled', updated_at: new Date() } },
  );
  return result.matchedCount > 0;
}

async function cancelBooking(phone, id) {
  requireMongo();
  const result = await (await mongo.collection('bookings')).updateOne(
    { _id: String(id), phone: String(phone), status: { $in: ['pending_owner_confirmation', 'confirmed'] } },
    { $set: { status: 'cancelled', updated_at: new Date() } },
  );
  return result.matchedCount > 0;
}

async function setHandoff(phone, reason) {
  requireMongo();
  const now = new Date();
  await (await mongo.collection('human_handoffs')).updateOne(
    { _id: String(phone) },
    { $set: { status: 'active', reason: String(reason || 'human requested').slice(0, 200), updated_at: now }, $setOnInsert: { created_at: now } },
    { upsert: true },
  );
}

async function hasActiveHandoff(phone) {
  if (!mongo.isEnabled()) return false;
  const record = await (await mongo.collection('human_handoffs')).findOne({ _id: String(phone), status: 'active' });
  return Boolean(record);
}

async function clearHandoff(phone) {
  requireMongo();
  const result = await (await mongo.collection('human_handoffs')).updateOne(
    { _id: String(phone), status: 'active' },
    { $set: { status: 'resolved', updated_at: new Date() } },
  );
  return result.matchedCount > 0;
}

async function deleteUserData(phone) {
  requireMongo();
  const sender = String(phone);
  const maskedPhone = maskPhone(sender);
  return mongo.transaction(async (database, session) => {
    const unanswered = database.collection('unanswered_questions');
    const unansweredRows = await unanswered.find(
      { masked_phone: maskedPhone },
      { projection: { _id: 1 }, session },
    ).toArray();
    const questionIds = unansweredRows.map((row) => row._id);
    const results = await Promise.all([
      database.collection('messages').deleteMany({ phone: sender }, { session }),
      database.collection('conversation_messages').deleteMany({ phone: sender }, { session }),
      database.collection('saved_items').deleteMany({ phone: sender }, { session }),
      database.collection('user_preferences').deleteOne({ _id: sender }, { session }),
      database.collection('webhook_events').deleteMany({ sender }, { session }),
      database.collection('outbound_messages').deleteMany({ recipient: sender }, { session }),
      database.collection('unanswered_questions').deleteMany({ masked_phone: maskedPhone }, { session }),
      database.collection('conversation_memory').deleteOne({ _id: sender }, { session }),
      database.collection('sessions').deleteOne({ _id: sender }, { session }),
      database.collection('followups').deleteOne({ _id: sender }, { session }),
      database.collection('human_handoffs').deleteOne({ _id: sender }, { session }),
      database.collection('admin_expenses').deleteMany({ owner_phone: sender }, { session }),
      database.collection('admin_reminders').deleteMany({ owner_phone: sender }, { session }),
      questionIds.length
        ? database.collection('reply_feedback').deleteMany({ question_id: { $in: questionIds } }, { session })
        : Promise.resolve({ deletedCount: 0 }),
    ]);
    return results.reduce((sum, result) => sum + Number(result.deletedCount || 0), 0);
  });
}

module.exports = {
  saveItem, listItems, markTaskDone, deleteItem, savePreference, getPreferences,
  findItem,
  recordConversation, recentConversation, findOrder, findBooking, createBookingRequest,
  getBookingById, setBookingStatus, cancelBooking, createExpense, listExpenses,
  createReminder, listReminders, cancelReminder, setHandoff, hasActiveHandoff, clearHandoff, deleteUserData,
  createScheduledMessage, listScheduledMessages, cancelScheduledMessage,
};
