/**
 * Evidence-backed Decision Engine (Phase 3 — AI Intelligence).
 * Policy validates proposals, Approval authorizes sensitive actions, Tool Registry
 * executes only authorized tools, and ai_decisions + ai_action_logs preserve audit proof.
 */
const { randomBytes } = require('crypto');
const { z } = require('zod');
const mongo = require('./mongo');
const records = require('./records');
const approvals = require('./approval-engine.service');
const toolRegistry = require('./tool-registry.service');
const agentRegistry = require('../data/agent-registry');
const { redactSensitiveText } = require('../utils/privacy');
const { maskPhone } = require('../utils/format');
const { logger } = require('../utils/logger');

const ProposalSchema = z.object({
  summary: z.string().max(400).default(''),
  reason: z.string().max(400).default(''),
  confidence: z.number().min(0).max(1).default(0.5),
  evidence: z.array(z.string().max(300)).max(8).default([]),
  expected_benefit: z.string().max(300).default(''),
  suggested_action: z.object({
    tool: z.string().max(80),
    input: z.record(z.any()).default({}),
  }).nullable().default(null),
  risk: z.enum(['low', 'medium', 'high']).default('low'),
  needs_human_handoff: z.boolean().default(false),
  reply: z.string().max(900).default(''),
});

const UNSUPPORTED_CLAIMS = [
  /\b(your booking is confirmed|booking confirmed|booking has been confirmed)\b/i,
  /\b(campaign (has been )?sent|broadcast (has been )?sent)\b/i,
  /\b(payment (has been )?received|refund (has been )?processed)\b/i,
  /\b(approval (has been )?granted|your data (has been )?deleted)\b/i,
];
const ESTIMATE_MARKERS = /\b(estimate|estimated|approximately|approx\.?|projected|roughly|~)\b/i;

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function createId() {
  return `DEC-${randomBytes(6).toString('hex').toUpperCase()}`;
}

function clean(value, max = 400) {
  return redactSensitiveText(String(value ?? '')).trim().slice(0, max);
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

function labelEstimate(text) {
  const safe = clean(text, 300);
  if (!safe) return { text: '', labeled: false };
  if (ESTIMATE_MARKERS.test(safe)) return { text: safe, labeled: true };
  return { text: `Estimate (unverified): ${safe}`.slice(0, 300), labeled: true };
}

function validateReplyClaims(reply) {
  const safe = clean(reply, 900);
  if (!safe) return { reply: '', hallucinationSuspected: false };
  // No Phase 3 tool can confirm bookings, send campaigns, process payments,
  // grant approvals, or erase data — any such claim in an AI reply is a hallucination.
  const hallucination = UNSUPPORTED_CLAIMS.some((pattern) => pattern.test(safe));
  return {
    reply: hallucination ? '' : safe,
    hallucinationSuspected: hallucination,
  };
}

function validateProposal({ proposal, intent, agentId, permissions, audience }) {
  const reasons = [];
  const action = proposal.suggested_action;
  if (intent?.suspicious) reasons.push('PROMPT_INJECTION_BLOCKED');
  if (action) {
    if (toolRegistry.FORBIDDEN_TOOL_NAMES.has(action.tool) || !toolRegistry.TOOLS[action.tool]) {
      reasons.push('FORBIDDEN_TOOL');
    } else {
      const agent = agentRegistry.getAgent(agentId);
      if (agent && !agent.allowedTools.includes(action.tool)) reasons.push('AGENT_TOOL_FORBIDDEN');
      if (!permissions.includes(toolRegistry.TOOLS[action.tool].permission)) reasons.push('TOOL_PERMISSION_DENIED');
      if (audience === 'customer' && toolRegistry.TOOLS[action.tool].requiresApproval) reasons.push('CUSTOMER_APPROVAL_REQUIRED');
    }
  }
  const toolRequiresApproval = Boolean(action && toolRegistry.TOOLS[action.tool]?.requiresApproval);
  return {
    allowed: reasons.length === 0,
    reasons,
    approvalRequired: Boolean(intent?.approvalRequired || proposal.risk === 'high' || toolRequiresApproval),
  };
}

async function buildRecommendation({ kind = 'general', reason = '', evidence = [], confidence = 0.5, expectedBenefit = '', suggestedAction = null, risk = 'low' } = {}) {
  const estimate = labelEstimate(expectedBenefit);
  return {
    kind: clean(kind, 60),
    reason: clean(reason, 400),
    supporting_data: evidence.slice(0, 8).map((item) => clean(item, 300)),
    confidence: Math.max(0, Math.min(1, Number(confidence) || 0)),
    expected_benefit: estimate.text,
    estimate_labeled: estimate.labeled,
    suggested_action: suggestedAction,
    risk: ['low', 'medium', 'high'].includes(risk) ? risk : 'low',
    created_at: new Date(),
  };
}

async function recordDecision({ phone = '', audience = 'owner', agentId = 'master', intent = {}, proposal = {}, context = null, correlationId = null, replyOverride = '' } = {}) {
  requireMongo();
  const parsed = ProposalSchema.safeParse(proposal || {});
  const safeProposal = parsed.success ? parsed.data : ProposalSchema.parse({});
  const permissions = Array.isArray(context?.permissions)
    ? context.permissions
    : (audience === 'owner'
      ? ['read:customer', 'read:business', 'read:knowledge', 'write:note', 'write:followup', 'owner:approval']
      : ['read:own', 'read:knowledge']);
  const policy = validateProposal({ proposal: safeProposal, intent, agentId, permissions, audience });
  const claimCheck = validateReplyClaims(replyOverride || safeProposal.reply);
  const estimate = labelEstimate(safeProposal.expected_benefit);
  const normalizedPhone = normalizePhone(phone);
  const now = new Date();
  const decision = {
    _id: createId(),
    phone: normalizedPhone || null,
    masked_phone: normalizedPhone ? maskPhone(normalizedPhone) : null,
    audience,
    agent_id: agentId,
    intent: String(intent?.intent || 'general').slice(0, 60),
    confidence: Number(safeProposal.confidence.toFixed(3)),
    summary: clean(safeProposal.summary, 400),
    reason: !policy.allowed ? policy.reasons.join(', ') : clean(safeProposal.reason, 400),
    evidence: safeProposal.evidence.map((item) => clean(item, 300)),
    expected_benefit: estimate.text,
    estimate_labeled: estimate.labeled,
    suggested_action: safeProposal.suggested_action,
    risk: safeProposal.risk,
    policy_status: policy.allowed ? 'validated' : 'blocked',
    approval_required: policy.approvalRequired,
    status: !policy.allowed ? 'blocked' : (claimCheck.hallucinationSuspected ? 'blocked' : 'proposed'),
    needs_human_handoff: Boolean(safeProposal.needs_human_handoff || intent?.suggestHumanHandoff || claimCheck.hallucinationSuspected),
    hallucination_suspected: claimCheck.hallucinationSuspected,
    reply: claimCheck.reply,
    approval_id: null,
    actions: [],
    correlation_id: correlationId || null,
    created_at: now,
    updated_at: now,
  };

  if (decision.status !== 'blocked' && decision.approval_required) {
    const approval = await approvals.requestApproval({
      runId: decision._id,
      workflowId: 'ai_orchestrator',
      nodeId: decision.suggested_action?.tool || 'ai_proposal',
      title: `AI decision approval: ${decision.suggested_action?.tool || decision.intent}`,
      description: decision.summary || decision.reason,
      risk: decision.risk,
      payload: {
        decision_id: decision._id,
        tool: decision.suggested_action?.tool || null,
        input: decision.suggested_action?.input || {},
        agent_id: decision.agent_id,
      },
      correlationId,
    });
    decision.approval_id = approval._id;
    decision.status = 'pending_approval';
  }

  await (await mongo.collection('ai_decisions')).insertOne(decision);
  await records.logAudit('ai_decision_recorded', {
    decision_id: decision._id,
    agent_id: decision.agent_id,
    intent: decision.intent,
    status: decision.status,
    approval_id: decision.approval_id,
    masked_phone: decision.masked_phone,
  });
  return decision;
}

async function getDecision(id) {
  requireMongo();
  return (await mongo.collection('ai_decisions')).findOne({ _id: String(id) });
}

async function listDecisions({ status = '', agentId = '', phone = '', limit = 50 } = {}) {
  requireMongo();
  const rows = await (await mongo.collection('ai_decisions')).find({}).sort({ created_at: -1 }).toArray();
  const normalized = normalizePhone(phone);
  return rows.filter((row) => {
    if (status && row.status !== status) return false;
    if (agentId && row.agent_id !== agentId) return false;
    if (normalized && row.phone !== normalized) return false;
    return true;
  }).slice(0, Math.min(200, Math.max(1, Number(limit) || 50)));
}

async function applyDecision(id, { approval = null } = {}) {
  requireMongo();
  const decision = await getDecision(id);
  if (!decision || ['blocked', 'rejected', 'expired'].includes(decision.status)) return decision;
  if (decision.approval_required) {
    const record = approval || (decision.approval_id ? await approvals.getApproval(decision.approval_id) : null);
    if (!record || record.status !== 'approved') return decision;
  }
  const action = decision.suggested_action;
  let actions = Array.isArray(decision.actions) ? decision.actions : [];
  if (action) {
    const result = await toolRegistry.executeTool(action.tool, action.input || {}, {
      decisionId: decision._id,
      approvalId: decision.approval_id,
      agentId: decision.agent_id,
      audience: decision.audience,
      phone: decision.phone,
      permissions: decision.audience === 'owner'
        ? ['read:customer', 'read:business', 'read:knowledge', 'write:note', 'write:followup', 'owner:approval']
        : ['read:own', 'read:knowledge'],
      approved: true,
      correlationId: decision.correlation_id,
    });
    actions = [...actions, { tool: action.tool, status: result.status, output: result.output || null, action_log_id: result.action_log_id || null, at: new Date() }];
  }
  const nextStatus = decision.approval_required ? 'executed' : (actions.length ? 'executed' : 'approved');
  await (await mongo.collection('ai_decisions')).updateOne(
    { _id: decision._id },
    { $set: { status: nextStatus, actions, updated_at: new Date() } },
  );
  await records.logAudit('ai_decision_executed', { decision_id: decision._id, status: nextStatus, tool_count: actions.length });
  return getDecision(decision._id);
}

async function onApprovalDecision(approval) {
  if (!approval || approval.workflow_id !== 'ai_orchestrator') return;
  const decision = await getDecision(approval.run_id);
  if (!decision) return;
  if (approval.status === 'approved') {
    await applyDecision(decision._id, { approval });
  } else if (['rejected', 'expired'].includes(approval.status)) {
    await (await mongo.collection('ai_decisions')).updateOne(
      { _id: decision._id },
      { $set: { status: approval.status, updated_at: new Date() } },
    );
    await records.logAudit('ai_decision_denied', { decision_id: decision._id, approval_status: approval.status });
  }
}

async function authorizeDecision(id, { decision = 'approved', decidedBy = 'owner_dashboard', note = '' } = {}) {
  requireMongo();
  const current = await getDecision(id);
  if (!current) return null;
  if (!['approved', 'rejected'].includes(decision)) throw new Error('INVALID_DECISION');
  if (!current.approval_required) {
    if (decision === 'rejected') {
      await (await mongo.collection('ai_decisions')).updateOne({ _id: current._id }, { $set: { status: 'rejected', updated_at: new Date() } });
      return getDecision(current._id);
    }
    return applyDecision(current._id);
  }
  const approval = await approvals[decision === 'approved' ? 'approve' : 'reject'](current.approval_id, { decidedBy, note });
  if (!approval) {
    logger.warn({ decision_id: current._id }, 'decision_engine.approval_missing');
    return getDecision(current._id);
  }
  return getDecision(current._id);
}

async function listEvaluations({ kind = '', limit = 50 } = {}) {
  requireMongo();
  const rows = await (await mongo.collection('ai_evaluations')).find({}).sort({ created_at: -1 }).toArray();
  return rows.filter((row) => !kind || row.kind === kind).slice(0, Math.min(200, Math.max(1, Number(limit) || 50)));
}

module.exports = {
  ProposalSchema, UNSUPPORTED_CLAIMS,
  validateProposal, validateReplyClaims, labelEstimate, buildRecommendation,
  recordDecision, getDecision, listDecisions, applyDecision, onApprovalDecision, authorizeDecision, listEvaluations,
};
