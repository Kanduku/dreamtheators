/**
 * Typed Tool Registry (Phase 3 — AI Intelligence).
 * Every tool has Zod input/output schemas, a narrow permission, risk level,
 * approval requirement, timeout, and audited execution log.
 * No arbitrary DB queries, shell/code execution, campaign sending, booking
 * confirmation, or consent modification tools exist.
 */
const { randomBytes } = require('crypto');
const { z } = require('zod');
const config = require('../config');
const mongo = require('./mongo');
const records = require('./records');
const businessContext = require('./business-context.service');
const ragRetrieval = require('./rag-retrieval.service');
const memoryManager = require('./memory-manager.service');
const approvals = require('./approval-engine.service');
const agentRegistry = require('../data/agent-registry');
const { redactSensitiveText } = require('../utils/privacy');
const { maskPhone } = require('../utils/format');
const { logger } = require('../utils/logger');

const FORBIDDEN_TOOL_NAMES = new Set([
  'confirm_booking', 'cancel_booking', 'send_campaign', 'send_message', 'delete_data',
  'update_consent', 'execute_sql', 'run_code', 'activate_workflow', 'publish_workflow',
  'run_workflow', 'approve_self', 'modify_settings',
]);

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function clean(value, max = 300) {
  return redactSensitiveText(String(value ?? '')).trim().slice(0, max);
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

async function queryRows(name, filter, sort = { created_at: -1 }, limit = 8) {
  try {
    return await (await mongo.collection(name)).find(filter).sort(sort).limit(limit).toArray();
  } catch {
    return [];
  }
}

async function logAction(entry) {
  if (!mongo.isEnabled()) return null;
  const record = {
    _id: `AIACT-${randomBytes(5).toString('hex').toUpperCase()}`,
    decision_id: entry.decisionId || null,
    approval_id: entry.approvalId || null,
    agent_id: entry.agentId || null,
    tool: entry.tool,
    status: entry.status,
    input_redacted: entry.input || {},
    output_summary: clean(entry.outputSummary || entry.error || '', 300),
    duration_ms: entry.ms || 0,
    correlation_id: entry.correlationId || null,
    created_at: new Date(),
  };
  try {
    await (await mongo.collection('ai_action_logs')).insertOne(record);
    await records.logAudit('ai_tool_action', {
      action_log_id: record._id,
      decision_id: record.decision_id,
      tool: record.tool,
      status: record.status,
    });
  } catch (err) {
    logger.warn({ err: err.name }, 'tool_registry.log_failed');
  }
  return record;
}

const TOOLS = {
  read_own_context: {
    description: 'Read the current customer’s own permission-filtered context for a reply.',
    inputSchema: z.object({ purpose: z.string().max(60).default('ai_reply') }),
    outputSchema: z.object({ text: z.string(), masked_phone: z.string().nullable(), permissions: z.array(z.string()) }),
    permission: 'read:own', risk: 'low', requiresApproval: false, timeoutMs: 4000,
    handler: async (input, ctx) => {
      const data = await businessContext.buildContext({ phone: ctx.phone, audience: 'customer', purpose: input.purpose });
      return { text: data.text, masked_phone: data.masked_phone, permissions: data.permissions };
    },
  },
  get_customer_context: {
    description: 'Owner-only bounded context for a single customer.',
    inputSchema: z.object({ phone: z.string().min(8).max(15).optional(), purpose: z.string().max(60).default('ai_analysis') }),
    outputSchema: z.object({ text: z.string(), masked_phone: z.string().nullable(), permissions: z.array(z.string()) }),
    permission: 'read:customer', risk: 'low', requiresApproval: false, timeoutMs: 5000,
    handler: async (input, ctx) => {
      const phone = normalizePhone(input.phone || ctx.phone);
      if (!phone) throw new Error('INVALID_PHONE');
      const data = await businessContext.buildContext({ phone, audience: 'owner', purpose: input.purpose });
      return { text: data.text, masked_phone: data.masked_phone, permissions: data.permissions };
    },
  },
  lookup_bookings: {
    description: 'Read recent bookings for one authorized phone; never confirms or modifies them.',
    inputSchema: z.object({ phone: z.string().min(8).max(15).optional(), status: z.string().max(30).optional(), limit: z.number().int().min(1).max(10).default(5) }),
    outputSchema: z.object({ bookings: z.array(z.record(z.any())) }),
    permission: 'read:customer', risk: 'low', requiresApproval: false, timeoutMs: 4000,
    handler: async (input, ctx) => {
      const phone = normalizePhone(input.phone || ctx.phone);
      if (!phone) throw new Error('INVALID_PHONE');
      const filter = { phone };
      if (input.status) filter.status = clean(input.status, 30);
      const rows = await queryRows('bookings', filter, { created_at: -1 }, input.limit);
      return { bookings: rows.map((row) => ({ ...row, phone: maskPhone(phone) })) };
    },
  },
  search_knowledge: {
    description: 'Hybrid retrieval from approved, permission-filtered knowledge documents.',
    inputSchema: z.object({ query: z.string().trim().min(2).max(500), category: z.string().max(60).optional(), limit: z.number().int().min(1).max(8).default(4) }),
    outputSchema: z.object({ context: z.string(), sources: z.array(z.record(z.any())), mode: z.string() }),
    permission: 'read:knowledge', risk: 'low', requiresApproval: false, timeoutMs: 6000,
    handler: async (input, ctx) => ragRetrieval.retrieve({
      query: input.query,
      audience: ctx.audience,
      category: input.category || '',
      limit: input.limit,
    }),
  },
  record_memory: {
    description: 'Store an unverified, private_owner AI observation (never customer-visible or verified).',
    inputSchema: z.object({ key: z.string().trim().min(1).max(80), value: z.string().trim().min(1).max(400), layer: z.enum(memoryManager.LAYERS).default('semantic') }),
    outputSchema: z.object({ memory_id: z.string(), status: z.literal('proposed'), visibility: z.literal('private_owner') }),
    permission: 'write:note', risk: 'low', requiresApproval: false, timeoutMs: 4000,
    handler: async (input, ctx) => {
      const saved = await memoryManager.remember({
        phone: ctx.phone,
        layer: input.layer,
        key: input.key,
        value: input.value,
        source: 'ai_observation',
        visibility: 'private_owner',
        status: 'proposed',
        correlationId: ctx.correlationId || null,
      });
      return { memory_id: saved._id, status: 'proposed', visibility: 'private_owner' };
    },
  },
  save_note: {
    description: 'Propose an internal owner note for one customer (requires owner approval).',
    inputSchema: z.object({ phone: z.string().min(8).max(15).optional(), text: z.string().trim().min(1).max(900) }),
    outputSchema: z.object({ note_id: z.string(), saved: z.literal(true) }),
    permission: 'write:note', risk: 'medium', requiresApproval: true, timeoutMs: 4000,
    handler: async (input, ctx) => {
      const phone = normalizePhone(input.phone || ctx.phone);
      if (!phone) throw new Error('INVALID_PHONE');
      const note = await records.saveItem(phone, input.text, 'note');
      return { note_id: note._id, saved: true };
    },
  },
  create_followup: {
    description: 'Schedule an opt-in follow-up reminder (requires owner approval; sends later).',
    inputSchema: z.object({ phone: z.string().min(8).max(15).optional(), text: z.string().trim().min(1).max(500) }),
    outputSchema: z.object({ scheduled: z.literal(true), masked_phone: z.string().nullable() }),
    permission: 'write:followup', risk: 'medium', requiresApproval: true, timeoutMs: 4000,
    handler: async (input, ctx) => {
      const phone = normalizePhone(input.phone || ctx.phone);
      if (!phone) throw new Error('INVALID_PHONE');
      const followup = require('./followup');
      await followup.schedule(phone, input.text);
      return { scheduled: true, masked_phone: maskPhone(phone) };
    },
  },
  notify_owner: {
    description: 'Propose a WhatsApp notification to the owner (requires owner approval).',
    inputSchema: z.object({ message: z.string().trim().min(1).max(500) }),
    outputSchema: z.object({ notified: z.literal(true) }),
    permission: 'owner:approval', risk: 'medium', requiresApproval: true, timeoutMs: 5000,
    handler: async (input) => {
      if (!config.ownerPhone) throw new Error('OWNER_PHONE_NOT_CONFIGURED');
      const whatsapp = require('./whatsapp');
      await whatsapp.text(config.ownerPhone, input.message);
      return { notified: true };
    },
  },
  draft_workflow: {
    description: 'Create an inactive draft workflow from a validated definition (requires approval; never activates).',
    inputSchema: z.object({
      name: z.string().trim().min(1).max(120),
      description: z.string().max(300).default(''),
      trigger: z.record(z.any()),
      nodes: z.array(z.record(z.any())).min(1).max(30),
    }),
    outputSchema: z.object({ workflow_id: z.string(), status: z.literal('draft') }),
    permission: 'owner:approval', risk: 'high', requiresApproval: true, timeoutMs: 5000,
    handler: async (input) => {
      const engine = require('./workflow-engine.service');
      const workflow = await engine.createWorkflow(input);
      return { workflow_id: workflow._id, status: workflow.status };
    },
  },
  dry_run_workflow: {
    description: 'Simulate a workflow definition with no side effects.',
    inputSchema: z.object({ definition: z.record(z.any()), context: z.record(z.any()).default({}) }),
    outputSchema: z.object({ ok: z.boolean(), simulated: z.literal(true), steps: z.array(z.record(z.any())) }),
    permission: 'owner:approval', risk: 'low', requiresApproval: false, timeoutMs: 6000,
    handler: async (input) => require('./workflow-executor.service').dryRun(input.definition, input.context),
  },
  request_approval: {
    description: 'Raise an owner approval request for a sensitive proposal.',
    inputSchema: z.object({ title: z.string().trim().min(1).max(200), description: z.string().max(500).default(''), risk: z.enum(['low', 'medium', 'high']).default('medium') }),
    outputSchema: z.object({ approval_id: z.string(), status: z.literal('pending') }),
    permission: 'owner:approval', risk: 'low', requiresApproval: false, timeoutMs: 4000,
    handler: async (input, ctx) => {
      const approval = await approvals.requestApproval({
        runId: ctx.decisionId || 'ai_proposal',
        workflowId: 'ai_orchestrator',
        nodeId: 'ai_proposal',
        title: input.title,
        description: input.description,
        risk: input.risk,
        payload: { decision_id: ctx.decisionId || null, tool: 'request_approval' },
        correlationId: ctx.correlationId || null,
      });
      return { approval_id: approval._id, status: 'pending' };
    },
  },
};

function listTools({ audience = 'owner', agentId = '' } = {}) {
  const allowed = agentId ? agentRegistry.getAgent(agentId)?.allowedTools || [] : null;
  return Object.entries(TOOLS)
    .filter(([name, tool]) => (allowed ? allowed.includes(name) : true))
    .filter(([name, tool]) => audience === 'owner' || ['read:own', 'read:knowledge'].includes(tool.permission))
    .map(([name, { description, inputSchema, outputSchema, permission, risk, requiresApproval, timeoutMs }]) => ({
      name, description, permission, risk, requiresApproval, timeoutMs,
      input_schema: inputSchema.describe(),
      output_schema: outputSchema.describe(),
    }));
}

function redactInput(input) {
  const result = {};
  for (const [key, value] of Object.entries(input || {})) {
    if (typeof value === 'string') result[key] = clean(value, 240);
    else if (typeof value === 'number' || typeof value === 'boolean') result[key] = value;
    else result[key] = '[structured]';
  }
  return result;
}

async function executeTool(name, input = {}, context = {}) {
  requireMongo();
  const safeInput = redactInput(input);
  const base = {
    decisionId: context.decisionId || null,
    approvalId: context.approvalId || null,
    agentId: context.agentId || null,
    correlationId: context.correlationId || null,
    tool: String(name || ''),
    input: safeInput,
  };
  const deny = async (error, status, code) => {
    await logAction({ ...base, status: 'blocked', error: code });
    const err = new Error(code);
    err.status = status;
    err.code = code;
    throw err;
  };

  if (FORBIDDEN_TOOL_NAMES.has(base.tool) || !Object.prototype.hasOwnProperty.call(TOOLS, base.tool)) {
    return deny(null, 403, 'TOOL_NOT_ALLOWED');
  }
  const tool = TOOLS[base.tool];
  const agent = context.agentId ? agentRegistry.getAgent(context.agentId) : null;
  if (context.agentId && (!agent || !agent.allowedTools.includes(base.tool))) {
    return deny(null, 403, 'AGENT_TOOL_FORBIDDEN');
  }
  const permissions = Array.isArray(context.permissions)
    ? context.permissions
    : (context.audience === 'owner' ? ['read:customer', 'read:business', 'read:knowledge', 'write:note', 'write:followup', 'owner:approval'] : ['read:own', 'read:knowledge']);
  if (!permissions.includes(tool.permission)) {
    return deny(null, 403, 'TOOL_PERMISSION_DENIED');
  }

  const parsed = tool.inputSchema.safeParse(input);
  if (!parsed.success) {
    await logAction({ ...base, status: 'invalid_input', error: 'INVALID_TOOL_INPUT' });
    const err = new Error('INVALID_TOOL_INPUT');
    err.status = 400;
    err.details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw err;
  }

  if (tool.requiresApproval && !context.approved) {
    const approval = await approvals.requestApproval({
      runId: context.decisionId || 'ai_proposal',
      workflowId: 'ai_orchestrator',
      nodeId: base.tool,
      title: `AI action approval: ${base.tool}`,
      description: clean(parsed.data.text || parsed.data.message || parsed.data.name || '', 300),
      risk: tool.risk,
      payload: { tool: base.tool, input: safeInput, decision_id: context.decisionId || null, agent_id: context.agentId || null },
      correlationId: context.correlationId || null,
    });
    await logAction({ ...base, approvalId: approval._id, status: 'awaiting_approval' });
    return { status: 'approval_required', tool: base.tool, approval };
  }

  const started = Date.now();
  let timer;
  try {
    const output = await Promise.race([
      tool.handler(parsed.data, context),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('TOOL_TIMEOUT')), tool.timeoutMs);
      }),
    ]);
    const validated = tool.outputSchema.safeParse(output);
    if (!validated.success) throw new Error('INVALID_TOOL_OUTPUT');
    const log = await logAction({ ...base, status: 'completed', outputSummary: JSON.stringify(validated.data).slice(0, 300), ms: Date.now() - started });
    return { status: 'executed', tool: base.tool, output: validated.data, action_log_id: log?._id || null };
  } catch (err) {
    const code = clean(err?.message || 'TOOL_FAILED', 80) || 'TOOL_FAILED';
    await logAction({ ...base, status: 'failed', error: code, ms: Date.now() - started });
    const wrapped = new Error(code);
    wrapped.status = 502;
    throw wrapped;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function listActionLogs({ decisionId = '', limit = 50 } = {}) {
  requireMongo();
  const filter = decisionId ? { decision_id: decisionId } : {};
  return (await mongo.collection('ai_action_logs')).find(filter).sort({ created_at: -1 })
    .limit(Math.min(200, Math.max(1, Number(limit) || 50))).toArray();
}

module.exports = {
  TOOLS, FORBIDDEN_TOOL_NAMES,
  listTools, executeTool, listActionLogs, logAction,
};
