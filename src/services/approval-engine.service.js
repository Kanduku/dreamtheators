/**
 * Approval Engine (Phase 2 — Event & Automation Foundation).
 * Human-in-the-loop gate for sensitive workflow steps; expiry + decision history.
 */
const { randomBytes } = require('crypto');
const config = require('../config');
const mongo = require('./mongo');
const records = require('./records');
const whatsapp = require('./whatsapp');
const { redactSensitiveText } = require('../utils/privacy');
const { logger } = require('../utils/logger');

const DEFAULT_EXPIRY_MINUTES = 60 * 24;
const decisionHandlers = new Set();

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function createId() {
  return `APR-${randomBytes(6).toString('hex').toUpperCase()}`;
}

function setDecisionHandler(fn) {
  decisionHandlers.clear();
  if (typeof fn === 'function') decisionHandlers.add(fn);
}

function addDecisionHandler(fn) {
  if (typeof fn === 'function') decisionHandlers.add(fn);
}

async function runDecisionHandlers(approval) {
  for (const handler of decisionHandlers) {
    await handler(approval);
  }
}

async function requestApproval({
  runId,
  workflowId,
  workflowName = '',
  nodeId,
  title,
  description = '',
  risk = 'medium',
  payload = {},
  expiresInMinutes = DEFAULT_EXPIRY_MINUTES,
  correlationId = null,
}) {
  requireMongo();
  const now = new Date();
  const minutes = Math.min(60 * 24 * 7, Math.max(1, Number(expiresInMinutes) || DEFAULT_EXPIRY_MINUTES));
  const approval = {
    _id: createId(),
    run_id: String(runId),
    workflow_id: String(workflowId),
    workflow_name: redactSensitiveText(workflowName).slice(0, 120),
    node_id: String(nodeId),
    title: redactSensitiveText(title).trim().slice(0, 200) || 'Approval required',
    description: redactSensitiveText(description).trim().slice(0, 500),
    risk: ['low', 'medium', 'high'].includes(risk) ? risk : 'medium',
    payload,
    status: 'pending',
    correlation_id: correlationId || null,
    requested_at: now,
    expires_at: new Date(now.getTime() + minutes * 60 * 1000),
    updated_at: now,
    history: [{ at: now, action: 'requested', actor: 'workflow_engine', note: '' }],
    decided_at: null,
    decided_by: null,
    decision_note: '',
  };
  await (await mongo.collection('automation_approvals')).insertOne(approval);
  await records.logAudit('automation_approval_requested', {
    approval_id: approval._id,
    run_id: approval.run_id,
    workflow_id: approval.workflow_id,
    risk: approval.risk,
  });

  if (config.ownerPhone) {
    try {
      const message = `Approval needed [${approval.risk}]: ${approval.title}\nApproval ID: ${approval._id}\nReview in the dashboard Approvals inbox.`;
      await whatsapp.text(config.ownerPhone, redactSensitiveText(message));
    } catch (err) {
      logger.warn({ err: err.name }, 'approval.owner_notification_failed');
    }
  }
  return approval;
}

async function decide(id, decision, { decidedBy = 'owner_dashboard', note = '' } = {}) {
  requireMongo();
  if (!['approved', 'rejected'].includes(decision)) throw new Error('Invalid approval decision');
  const now = new Date();
  const result = await (await mongo.collection('automation_approvals')).findOneAndUpdate(
    { _id: String(id), status: 'pending' },
    {
      $set: {
        status: decision,
        decided_at: now,
        decided_by: redactSensitiveText(decidedBy).slice(0, 80) || 'owner_dashboard',
        decision_note: redactSensitiveText(note).trim().slice(0, 300),
        updated_at: now,
      },
      $push: {
        history: {
          at: now,
          action: decision,
          actor: redactSensitiveText(decidedBy).slice(0, 80) || 'owner_dashboard',
          note: redactSensitiveText(note).trim().slice(0, 300),
        },
      },
    },
    { returnDocument: 'after' },
  );
  const approval = result?.value || result;
  if (!approval) return null;
  await records.logAudit(`automation_approval_${decision}`, {
    approval_id: approval._id,
    run_id: approval.run_id,
    decided_by: approval.decided_by,
  });
  try {
    const eventEngine = require('./event-engine.service');
    await eventEngine.publish(
      decision === 'approved' ? 'approval.granted' : 'approval.rejected',
      { approval_id: approval._id, run_id: approval.run_id, decided_by: approval.decided_by },
      { actor: approval.decided_by, source: 'approval_engine' },
    );
  } catch (err) {
    logger.warn({ err: err.name }, 'approval.event_publish_failed');
  }
  await runDecisionHandlers(approval);
  return approval;
}

async function approve(id, options = {}) { return decide(id, 'approved', options); }
async function reject(id, options = {}) { return decide(id, 'rejected', options); }

async function expireApprovals() {
  if (!mongo.isEnabled()) return 0;
  const now = new Date();
  const expired = await (await mongo.collection('automation_approvals')).find({ status: 'pending', expires_at: { $lte: now } }).limit(50).toArray();
  for (const approval of expired) {
    const result = await (await mongo.collection('automation_approvals')).updateOne(
      { _id: approval._id, status: 'pending' },
      {
        $set: {
          status: 'expired',
          decided_at: now,
          decided_by: 'system',
          decision_note: 'Approval expired',
          updated_at: now,
        },
        $push: { history: { at: now, action: 'expired', actor: 'system', note: 'Approval expired' } },
      },
    );
    if (result.modifiedCount) await runDecisionHandlers({ ...approval, status: 'expired' });
  }
  return expired.length;
}

async function listApprovals({ status = '', limit = 50 } = {}) {
  requireMongo();
  const filter = status ? { status } : {};
  return (await mongo.collection('automation_approvals'))
    .find(filter)
    .sort({ requested_at: -1 })
    .limit(Math.min(200, Math.max(1, Number(limit) || 50)))
    .toArray();
}

async function getApproval(id) {
  requireMongo();
  return (await mongo.collection('automation_approvals')).findOne({ _id: String(id) });
}

module.exports = {
  setDecisionHandler, addDecisionHandler, requestApproval, approve, reject, expireApprovals, listApprovals, getApproval,
};
