const { createHash, randomUUID } = require('crypto');
const mongo = require('./mongo');
const { maskPhone } = require('../utils/format');
const { logger } = require('../utils/logger');
const { redactSensitiveText } = require('../utils/privacy');

const NLU_REVIEW_TTL_DAYS = 30;
const REVIEWABLE_INTENTS = new Set([
  'appointment_request', 'availability', 'lookup', 'cancellation_request', 'negated_action',
  'conditional_action', 'completed_action',
  'pricing', 'contact', 'projects', 'owner_location', 'owner_profile', 'capabilities',
  'help', 'handoff', 'message_request', 'note', 'reminder', 'expense', 'privacy',
  'greeting', 'gratitude', 'smalltalk', 'decline', 'acknowledgment', 'question', 'other',
]);

function normalizeQuestion(value) {
  return String(value || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function redactReviewText(value) {
  return redactSensitiveText(value)
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]')
    .replace(/\bhttps?:\/\/\S+/gi, '[link]')
    .replace(/(?<!\w)(?:\+?\d[\s().-]*){10,15}(?!\w)/g, '[phone]')
    .replace(/\b(?:password|passcode|otp|verification code)\b\s*(?:is|:|=)?\s*\S+/gi, '[credential]')
    .replace(/\b(my name is|i am|i'm|this is)\s+([^.!?,;\n]+)/giu, (_match, label, value) => {
      const words = value.trim().split(/\s+/);
      const stopWords = new Set(['and', 'please', 'can', 'could', 'want', 'need', 'asking', 'looking', 'calling', 'here', 'fine', 'available', 'from', 'about', 'for', 'to', 'at', 'in', 'not', 'just', 'sure', 'trying', 'confused', 'sorry']);
      const name = [];
      while (name.length < 3 && words.length && !stopWords.has(words[0].toLowerCase())) name.push(words.shift());
      return name.length ? `${label} [name]${words.length ? ` ${words.join(' ')}` : ''}` : `${label} ${value}`;
    })
    .slice(0, 500);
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

async function recordNluReview({ phone, text, baseline, candidate }) {
  if (!mongo.isEnabled()) return null;
  const now = new Date();
  const record = {
    _id: randomUUID(),
    masked_phone: maskPhone(phone),
    phone_hash: createHash('sha256').update(String(phone || '')).digest('hex'),
    redacted_text: redactReviewText(text),
    baseline_intent: String(baseline?.intent || 'unknown').slice(0, 60),
    baseline_confidence: Math.max(0, Math.min(1, Number(baseline?.confidence) || 0)),
    baseline_version: String(baseline?.classifierVersion || 'unknown').slice(0, 32),
    candidate_intent: String(candidate?.intent || 'unknown').slice(0, 60),
    candidate_confidence: Math.max(0, Math.min(1, Number(candidate?.confidence) || 0)),
    candidate_version: String(candidate?.classifierVersion || 'unknown').slice(0, 32),
    disagreement: baseline?.intent !== candidate?.intent,
    status: 'pending',
    created_at: now,
    expires_at: new Date(now.getTime() + NLU_REVIEW_TTL_DAYS * 24 * 60 * 60 * 1000),
  };
  if (!record.redacted_text) return null;
  try {
    const collection = await mongo.collection('nlu_review_cases');
    const pendingCount = await collection.countDocuments({ status: 'pending', expires_at: { $gt: now } });
    if (pendingCount >= 200) return null;
    await collection.insertOne(record);
    return record._id;
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'nlu.review_case_store_failed');
    return null;
  }
}

async function listNluReviews(limit = 5) {
  if (!mongo.isEnabled()) return [];
  return (await mongo.collection('nlu_review_cases'))
    .find({ status: 'pending', expires_at: { $gt: new Date() } })
    .sort({ created_at: 1 })
    .limit(Math.min(20, Math.max(1, Number(limit) || 5)))
    .toArray();
}

async function listReviewedNluCases(limit = 5, offset = 0) {
  if (!mongo.isEnabled()) return [];
  return (await mongo.collection('nlu_review_cases'))
    .find({ status: 'reviewed', expires_at: { $gt: new Date() } })
    .sort({ reviewed_at: -1 })
    .skip(Math.max(0, Math.min(5000, Number(offset) || 0)))
    .limit(Math.min(10, Math.max(1, Number(limit) || 5)))
    .toArray();
}

async function labelNluReview(id, intent, reviewedBy) {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required to label NLU review cases');
  const reviewedIntent = String(intent || '').trim().toLowerCase();
  if (!id || !REVIEWABLE_INTENTS.has(reviewedIntent)) {
    throw new Error('A review ID and a supported intent label are required');
  }
  const holdout = Number.parseInt(createHash('sha256').update(String(id)).digest('hex').slice(-2), 16) % 5 === 0;
  const result = await (await mongo.collection('nlu_review_cases')).updateOne(
    { _id: String(id), status: 'pending', expires_at: { $gt: new Date() } },
    { $set: { status: 'reviewed', reviewed_intent: reviewedIntent, review_split: holdout ? 'holdout' : 'train', reviewed_by: String(reviewedBy || '').slice(0, 80), reviewed_at: new Date() } },
  );
  if (!result.matchedCount) throw new Error('NLU review case was not found, expired, or already labeled');
  return true;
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

module.exports = {
  normalizeQuestion, findApproved, recordUnanswered, listUnanswered, approve, approvedContext,
  redactReviewText, recordNluReview, listNluReviews, listReviewedNluCases, labelNluReview,
};
