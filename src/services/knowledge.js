const { randomUUID } = require('crypto');
const mongo = require('./mongo');
const { maskPhone } = require('../utils/format');
const { logger } = require('../utils/logger');
const { redactSensitiveText } = require('../utils/privacy');

function normalizeQuestion(value) {
  return String(value || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

async function findApproved(question) {
  if (!mongo.isEnabled()) return null;
  const normalized = normalizeQuestion(question);
  if (!normalized) return null;
  const collection = await mongo.collection('approved_knowledge');
  const records = await collection.find({ normalized_question: normalized, active: { $ne: false } }).limit(1).toArray();
  return records[0] || null;
}

async function recordUnanswered({ phone, text, category = 'unclear', reason, suggestedReply = '' }) {
  if (!mongo.isEnabled()) return null;
  const record = {
    _id: randomUUID(),
    timestamp: new Date(),
    masked_phone: maskPhone(phone),
    message_text: String(text || '').slice(0, 1200),
    category: String(category).slice(0, 80),
    reason: String(reason || 'needs owner review').slice(0, 200),
    suggested_reply_draft: String(suggestedReply || '').slice(0, 900),
    status: 'pending',
    created_at: new Date(),
    updated_at: new Date(),
  };
  try {
    await (await mongo.collection('unanswered_questions')).insertOne(record);
    const digits = String(phone || '').replace(/\D/g, '');
    void require('./event-emitter').emit('message.unanswered', {
      phone: /^\d{8,15}$/.test(digits) ? digits : undefined,
      question: record.message_text.slice(0, 500),
    }, { idempotencyKey: `unanswered:${record._id}`, source: 'knowledge' });
    return record._id;
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'learning.unanswered_store_failed');
    return null;
  }
}

async function listUnanswered(limit = 5) {
  if (!mongo.isEnabled()) return [];
  return (await mongo.collection('unanswered_questions'))
    .find({ status: 'pending' }).sort({ created_at: 1 }).limit(Math.min(20, Math.max(1, Number(limit) || 5))).toArray();
}

async function approve(id, answer, approvedBy) {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required to approve saved answers');
  if (!id || !String(answer || '').trim()) throw new Error('An unanswered-question ID and answer are required');
  const now = new Date();
  let record;
  await mongo.transaction(async (database, session) => {
    const unanswered = database.collection('unanswered_questions');
    const pending = await unanswered.findOne({ _id: id, status: 'pending' }, { session });
    if (!pending) throw new Error('Unanswered question was not found or was already reviewed');
    const normalized = normalizeQuestion(pending.message_text);
    if (!normalized) throw new Error('The saved question cannot be approved because it is empty');
    record = {
      _id: normalized,
      normalized_question: normalized,
      question: String(pending.message_text).trim().slice(0, 1200),
      answer: redactSensitiveText(answer).trim().slice(0, 900),
      active: true,
      created_at: now,
      updated_at: now,
      approved_by: String(approvedBy || '').slice(0, 80),
      approved_at: now,
    };
    await database.collection('approved_knowledge').updateOne(
      { _id: normalized },
      { $set: { ...record, updated_at: now }, $setOnInsert: { created_at: now } },
      { upsert: true, session },
    );
    await unanswered.updateOne(
      { _id: id, status: 'pending' },
      { $set: { status: 'approved', approved_answer: record.answer, approved_by: record.approved_by, approved_at: now, updated_at: now } },
      { session },
    );
    await database.collection('reply_feedback').insertOne({
      type: 'owner_approved_answer',
      question_id: id,
      question: record.question,
      approved_answer: record.answer,
      approved_by: record.approved_by,
      created_at: now,
    }, { session });
  });
  return record;
}

async function approvedContext(question) {
  if (!mongo.isEnabled()) return '';
  const terms = new Set(normalizeQuestion(question).split(' ').filter((term) => term.length > 2));
  if (!terms.size) return '';
  const records = await (await mongo.collection('approved_knowledge'))
    .find({ active: { $ne: false } }, { projection: { question: 1, answer: 1 } }).limit(200).toArray();
  return records.map((record) => {
    const words = new Set(normalizeQuestion(`${record.question} ${record.answer}`).split(' '));
    const score = [...terms].filter((term) => words.has(term)).length / terms.size;
    return { record, score };
  }).filter(({ score }) => score >= 0.25).sort((a, b) => b.score - a.score).slice(0, 4)
    .map(({ record }) => `Approved answer to "${record.question}": ${record.answer}`).join('\n');
}

module.exports = { normalizeQuestion, findApproved, recordUnanswered, listUnanswered, approve, approvedContext };
