/**
 * Workflow Executor (Phase 2 — Event & Automation Foundation).
 * Executes validated workflow definitions with persistent run/execution state,
 * idempotent node execution, approval pauses, delays, parallel branches,
 * cancellation, replay, and crash recovery.
 */
const { randomBytes } = require('crypto');
const config = require('../config');
const mongo = require('./mongo');
const activities = require('./activities');
const customers = require('./customers');
const followup = require('./followup');
const whatsapp = require('./whatsapp');
const records = require('./records');
const approvals = require('./approval-engine.service');
const eventEngine = require('./event-engine.service');
const { validateDefinition } = require('../data/workflow-schema');
const { redactSensitiveText } = require('../utils/privacy');
const { logger } = require('../utils/logger');

const MAX_STEPS = 40;
const STALE_MS = 120000;
const MAX_CONCURRENT_RUNS = 5;
const ACTIVE_STATUSES = ['running', 'waiting', 'awaiting_approval'];
const activeRuns = new Set();
let decisionRegistered = false;

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function createId(prefix) {
  return `${prefix}-${randomBytes(6).toString('hex').toUpperCase()}`;
}

function bound(value, max = 500, depth = 0) {
  if (depth > 3 || value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return redactSensitiveText(value).slice(0, max);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => bound(item, max, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, 25)) out[String(key).slice(0, 80)] = bound(item, max, depth + 1);
    return out;
  }
  return null;
}

function createContext(input = {}) {
  return { ...bound(input || {}), vars: bound(input?.vars || {}, 300) || {} };
}

function getPath(context, field) {
  return String(field || '').split('.').reduce((current, part) => (
    current && typeof current === 'object' ? current[part] : undefined
  ), context);
}

function interpolate(text, context) {
  return String(text || '').replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, path) => {
    const value = getPath(context, path);
    if (value === undefined || value === null) return '';
    return String(value).slice(0, 200);
  });
}

function evaluateCondition(cfg, context) {
  const actual = getPath(context, cfg.field);
  const expected = cfg.value;
  switch (cfg.operator) {
    case 'exists': return actual !== undefined && actual !== null;
    case 'eq': return String(actual) === String(expected);
    case 'neq': return String(actual) !== String(expected);
    case 'gt': return Number(actual) > Number(expected);
    case 'gte': return Number(actual) >= Number(expected);
    case 'lt': return Number(actual) < Number(expected);
    case 'lte': return Number(actual) <= Number(expected);
    case 'in': return Array.isArray(expected) && expected.map(String).includes(String(actual));
    case 'contains': return Array.isArray(actual)
      ? actual.map(String).includes(String(expected))
      : String(actual ?? '').includes(String(expected ?? ''));
    default: return false;
  }
}

function branchTargetIds(definition) {
  const ids = new Set();
  for (const node of definition.nodes) {
    const cfg = node.config || {};
    if (node.type === 'parallel') {
      for (const branch of cfg.branches || []) for (const id of branch) ids.add(id);
    }
    if (node.type === 'condition') {
      if (cfg.on_true) ids.add(String(cfg.on_true));
      if (cfg.on_false) ids.add(String(cfg.on_false));
    }
    if (node.type === 'approval' && cfg.on_reject) ids.add(String(cfg.on_reject));
  }
  return ids;
}

function computeDefaultNext(definition, node, excludedIds = branchTargetIds(definition)) {
  if (!node) return null;
  if (Array.isArray(node.next) && node.next.length) return node.next[0];
  const index = definition.nodes.findIndex((item) => item.id === node.id);
  for (let i = index + 1; i < definition.nodes.length; i += 1) {
    if (!excludedIds.has(definition.nodes[i].id)) return definition.nodes[i].id;
  }
  return null;
}

function firstNodeId(definition, excludedIds = branchTargetIds(definition)) {
  return definition.nodes.find((node) => !excludedIds.has(node.id))?.id || null;
}

function effectivePhone(context) {
  const candidate = String(context.phone || context.customer_phone || context.masked_phone || '').replace(/\D/g, '');
  return /^\d{8,15}$/.test(candidate) ? candidate : null;
}

async function runAction(node, context, { simulate = false, idempotencyKey = null } = {}) {
  const cfg = node.config || {};
  const action = cfg.action;
  if (action === 'log_activity') {
    const phone = effectivePhone(context) || (/^\d{8,15}$/.test(String(config.ownerPhone || '').replace(/\D/g, '')) ? String(config.ownerPhone).replace(/\D/g, '') : null);
    if (!phone) throw new Error('log_activity requires a valid phone');
    const summary = redactSensitiveText(interpolate(cfg.summary || node.label || 'Workflow action', context)).slice(0, 300);
    if (simulate) return { simulated: true, action, summary, phone };
    const record = await activities.logActivity({
      phone,
      type: activities.ACTIVITY_TYPES.has(cfg.type) ? cfg.type : 'workflow_action',
      summary,
      source: 'workflow',
      refId: context.event_id || context.run_id || null,
      correlationId: context.correlation_id || null,
      actor: 'workflow_engine',
      idempotencyKey: idempotencyKey ? `activity:${idempotencyKey}` : null,
    });
    return { action, activity_id: record._id, summary };
  }
  if (action === 'tag_customer') {
    const phone = effectivePhone(context);
    if (!phone) throw new Error('tag_customer requires a valid phone');
    const tag = String(cfg.tag || '').trim().toLowerCase().slice(0, 40);
    if (!tag) throw new Error('tag_customer requires a tag');
    if (simulate) return { simulated: true, action, phone, tag };
    await customers.upsertCustomer({ phone, tags: [tag], source: 'workflow' });
    return { action, phone, tag };
  }
  if (action === 'create_followup') {
    const phone = effectivePhone(context);
    if (!phone) throw new Error('create_followup requires a valid phone');
    if (!config.followupEnabled) return { action, skipped: 'followup_disabled' };
    const delayMinutes = Math.min(10080, Math.max(1, Number(cfg.delayMinutes) || 60));
    const dueAt = new Date(Date.now() + delayMinutes * 60 * 1000);
    const text = redactSensitiveText(interpolate(cfg.text || 'Just checking in.', context)).slice(0, 900);
    if (simulate) return { simulated: true, action, phone, due_at: dueAt.toISOString(), text };
    await (await mongo.collection('followups')).updateOne(
      { _id: phone },
      { $set: { phone, text, due_at: dueAt, status: 'pending', attempts: 0, source: 'workflow', updated_at: new Date() }, $setOnInsert: { created_at: new Date() } },
      { upsert: true },
    );
    return { action, phone, due_at: dueAt.toISOString() };
  }
  if (action === 'notify_owner') {
    const text = redactSensitiveText(interpolate(cfg.text || node.label || 'Automation notification', context)).slice(0, 1000);
    if (!config.ownerPhone) return { action, skipped: 'owner_phone_unconfigured' };
    if (simulate) return { simulated: true, action, text };
    const result = await whatsapp.text(config.ownerPhone, text);
    if (!result.ok) throw new Error(`Owner notification failed: ${whatsapp.failureReason(result) || 'send_failed'}`);
    return { action, sent: true, wa_message_id: result.waMessageId || null };
  }
  throw new Error(`Unsupported workflow action: ${action}`);
}

function runLogic(node, context, { simulate = false } = {}) {
  const cfg = node.config || {};
  const nextContext = { ...context, vars: { ...(context.vars || {}) } };
  if (cfg.operation === 'set_variable') {
    const key = String(cfg.key || '').slice(0, 80);
    if (!key) throw new Error('set_variable requires key');
    const value = typeof cfg.value === 'string' ? interpolate(cfg.value, context) : bound(cfg.value, 300);
    nextContext.vars[key] = value;
    return { context: nextContext, output: { operation: 'set_variable', key, value, simulated: simulate } };
  }
  if (cfg.operation === 'merge') {
    const values = bound(cfg.values || {}, 300);
    nextContext.vars = { ...nextContext.vars, ...values };
    return { context: nextContext, output: { operation: 'merge', simulated: simulate } };
  }
  throw new Error('Invalid logic operation');
}

async function runInlineBranch(branch, context, definition, byId, simulate) {
  let branchContext = { ...context, vars: { ...(context.vars || {}) } };
  const steps = [];
  for (const id of branch) {
    const node = byId.get(id);
    if (!node) throw new Error(`Unknown branch node ${id}`);
    if (node.type === 'logic') {
      const result = runLogic(node, branchContext, { simulate });
      branchContext = result.context;
      steps.push({ node_id: id, type: 'logic', output: result.output });
    } else if (node.type === 'action') {
      const output = await runAction(node, branchContext, { simulate });
      steps.push({ node_id: id, type: 'action', output });
    } else {
      throw new Error(`Unsupported node in parallel branch: ${node.type}`);
    }
  }
  return { context: branchContext, steps };
}

async function executeNode(node, run, definition, context, { simulate = false, idempotencyKey = null } = {}) {
  const cfg = node.config || {};
  const byId = new Map(definition.nodes.map((item) => [item.id, item]));
  if (node.type === 'condition') {
    const matched = evaluateCondition(cfg, context);
    const next = matched ? (cfg.on_true ?? null) : (cfg.on_false ?? null);
    return { status: 'completed', context, next, output: { matched, branch: matched ? 'true' : 'false', next } };
  }
  if (node.type === 'logic') {
    const result = runLogic(node, context, { simulate });
    return { status: 'completed', context: result.context, next: computeDefaultNext(definition, node), output: result.output };
  }
  if (node.type === 'action') {
    const output = await runAction(node, context, { simulate, idempotencyKey });
    return { status: 'completed', context, next: computeDefaultNext(definition, node), output };
  }
  if (node.type === 'parallel') {
    const settled = await Promise.allSettled(
      cfg.branches.map((branch) => runInlineBranch(branch, context, definition, byId, simulate)),
    );
    const failures = settled.filter((item) => item.status === 'rejected');
    if (failures.length) throw new Error(`Parallel branch failed: ${failures[0].reason?.message || 'unknown'}`);
    const mergedVars = {};
    const steps = [];
    for (const item of settled) {
      Object.assign(mergedVars, item.value.context.vars || {});
      steps.push(...item.value.steps);
    }
    const nextContext = { ...context, vars: { ...(context.vars || {}), ...mergedVars } };
    return { status: 'completed', context: nextContext, next: computeDefaultNext(definition, node), output: { branches: settled.length, steps } };
  }
  if (node.type === 'delay') {
    if (simulate) {
      return { status: 'completed', context, next: computeDefaultNext(definition, node), output: { simulated: true, delayMinutes: cfg.delayMinutes } };
    }
    const minutes = Math.min(10080, Math.max(1, Number(cfg.delayMinutes) || 60));
    return { status: 'waiting', resumeAt: new Date(Date.now() + minutes * 60 * 1000), output: { delayMinutes: minutes } };
  }
  if (node.type === 'approval') {
    if (simulate) {
      return { status: 'completed', context, next: computeDefaultNext(definition, node), output: { simulated: true, approval_required: true, title: cfg.title } };
    }
    const approval = await approvals.requestApproval({
      runId: run._id,
      workflowId: run.workflow_id,
      workflowName: definition.name,
      nodeId: node.id,
      title: interpolate(cfg.title, context),
      description: interpolate(cfg.description, context),
      risk: cfg.risk,
      expiresInMinutes: cfg.expiresInMinutes,
      payload: { context },
      correlationId: context.correlation_id,
    });
    return { status: 'awaiting_approval', context, approval_id: approval._id, output: { approval_id: approval._id, title: approval.title } };
  }
  throw new Error(`Unsupported node type: ${node.type}`);
}

async function publishRunEvent(name, run, extra = {}) {
  try {
    await eventEngine.publish(name, { run_id: run._id, workflow_id: run.workflow_id, ...extra }, {
      correlationId: run.correlation_id,
      source: 'workflow_engine',
    });
  } catch (err) {
    logger.warn({ err: err.name, event: name }, 'workflow_engine.event_publish_failed');
  }
}

async function loadVersion(workflowId, version) {
  return (await mongo.collection('workflow_versions')).findOne({ _id: `${workflowId}:v${version}` });
}

async function executeRun(runId) {
  requireMongo();
  if (activeRuns.has(runId)) return null;
  activeRuns.add(runId);
  const runs = await mongo.collection('workflow_runs');
  const executions = await mongo.collection('workflow_executions');
  try {
    const run = await runs.findOne({ _id: runId });
    if (!run || !['running', 'waiting'].includes(run.status)) return run || null;
    const version = await loadVersion(run.workflow_id, run.version);
    if (!version) throw new Error(`Workflow version ${run.workflow_id}:v${run.version} not found`);
    const definition = validateDefinition(version.definition);
    const byId = new Map(definition.nodes.map((node) => [node.id, node]));
    const branchIds = branchTargetIds(definition);
    let context = createContext(run.context);
    context.run_id = run._id;
    let cursor = run.current_node_id || firstNodeId(definition, branchIds);
    let steps = 0;

    while (cursor && steps < MAX_STEPS) {
      steps += 1;
      const node = byId.get(cursor);
      if (!node) throw new Error(`Unknown workflow node: ${cursor}`);
      const idempotencyKey = `exec:${run._id}:${node.id}:${run.attempt || 0}`;
      const prior = await executions.findOne({ idempotency_key: idempotencyKey });
      if (prior && ['completed', 'awaiting_approval'].includes(prior.status)) {
        if (prior.status === 'awaiting_approval') {
          await runs.updateOne({ _id: run._id }, { $set: { status: 'awaiting_approval', current_node_id: node.id, updated_at: new Date() } });
          return runs.findOne({ _id: run._id });
        }
        cursor = prior.output?.next ?? computeDefaultNext(definition, node, branchIds);
        continue;
      }
      const execution = {
        _id: createId('EXE'),
        run_id: run._id,
        workflow_id: run.workflow_id,
        node_id: node.id,
        node_type: node.type,
        status: 'running',
        idempotency_key: idempotencyKey,
        correlation_id: run.correlation_id || null,
        input: bound(context, 300),
        started_at: new Date(),
      };
      await executions.insertOne(execution);
      let result;
      try {
        result = await executeNode(node, run, definition, context, { idempotencyKey });
      } catch (err) {
        await executions.updateOne(
          { _id: execution._id },
          { $set: { status: 'failed', error: String(err.message).slice(0, 300), completed_at: new Date(), updated_at: new Date() } },
        );
        throw err;
      }
      if (result.status === 'awaiting_approval') {
        await executions.updateOne(
          { _id: execution._id },
          { $set: { status: 'awaiting_approval', output: bound(result.output), updated_at: new Date() } },
        );
        await runs.updateOne(
          { _id: run._id },
          { $set: { status: 'awaiting_approval', current_node_id: node.id, approval_id: result.approval_id, updated_at: new Date() } },
        );
        return runs.findOne({ _id: run._id });
      }
      if (result.status === 'waiting') {
        await executions.updateOne(
          { _id: execution._id },
          { $set: { status: 'completed', output: bound(result.output), completed_at: new Date(), updated_at: new Date() } },
        );
        await runs.updateOne(
          { _id: run._id },
          { $set: { status: 'waiting', current_node_id: node.id, resume_at: result.resumeAt, updated_at: new Date() } },
        );
        return runs.findOne({ _id: run._id });
      }
      context = result.context || context;
      await executions.updateOne(
        { _id: execution._id },
        {
          $set: {
            status: 'completed',
            output: bound({ ...result.output, next: result.next ?? null }),
            context_after: bound(context, 300),
            completed_at: new Date(),
            updated_at: new Date(),
          },
        },
      );
      cursor = result.next === null ? null : (result.next ?? computeDefaultNext(definition, node, branchIds));
    }
    if (cursor && steps >= MAX_STEPS) throw new Error('Workflow exceeded maximum step limit');
    await runs.updateOne(
      { _id: run._id },
      { $set: { status: 'completed', current_node_id: null, completed_at: new Date(), updated_at: new Date() } },
    );
    const completed = await runs.findOne({ _id: run._id });
    await publishRunEvent('workflow.run_completed', completed);
    return completed;
  } catch (err) {
    const run = await runs.findOne({ _id: runId });
    if (run) {
      await runs.updateOne(
        { _id: run._id },
        { $set: { status: 'failed', error: String(err.message).slice(0, 300), completed_at: new Date(), updated_at: new Date() } },
      );
      await executions.updateMany(
        { run_id: run._id, status: 'running' },
        { $set: { status: 'failed', error: String(err.message).slice(0, 300), completed_at: new Date(), updated_at: new Date() } },
      );
      await publishRunEvent('workflow.run_failed', run, { error: String(err.message).slice(0, 300) });
    }
    logger.warn({ run_id: runId, err: err.name, message: err.message }, 'workflow_engine.run_failed');
    return runs.findOne({ _id: runId });
  } finally {
    activeRuns.delete(runId);
  }
}

async function startRun(workflowId, input = {}, options = {}) {
  requireMongo();
  const workflows = await mongo.collection('workflows');
  const workflow = await workflows.findOne({ _id: String(workflowId) });
  if (!workflow) throw new Error('WORKFLOW_NOT_FOUND');
  if (workflow.status !== 'active') throw new Error('WORKFLOW_NOT_ACTIVE');
  if (options.sourceEventId) {
    const duplicate = await (await mongo.collection('workflow_runs')).findOne({
      workflow_id: workflow._id,
      source_event_id: String(options.sourceEventId),
    });
    if (duplicate) return duplicate;
  }
  const activeCount = await (await mongo.collection('workflow_runs')).countDocuments({
    workflow_id: workflow._id,
    status: { $in: ACTIVE_STATUSES },
  });
  if (activeCount >= MAX_CONCURRENT_RUNS) throw new Error('WORKFLOW_CONCURRENCY_LIMIT');
  const now = new Date();
  const run = {
    _id: createId('RUN'),
    workflow_id: workflow._id,
    version: workflow.version,
    status: 'running',
    trigger: options.triggerType || workflow.trigger?.type || 'manual',
    source_event_id: options.sourceEventId || null,
    correlation_id: options.correlationId || null,
    replayed_from: options.replayedFrom || null,
    context: createContext(input),
    current_node_id: null,
    attempt: 0,
    approval_id: null,
    approval_decision: null,
    error: null,
    started_at: now,
    updated_at: now,
  };
  await (await mongo.collection('workflow_runs')).insertOne(run);
  return executeRun(run._id);
}

async function startRunsForEvent(event) {
  if (!mongo.isEnabled()) return [];
  try {
    const workflows = await (await mongo.collection('workflows'))
      .find({ status: 'active', 'trigger.type': 'event', 'trigger.event': event.name })
      .limit(50)
      .toArray();
    const runs = [];
    for (const workflow of workflows) {
      try {
        const run = await startRun(workflow._id, {
          ...event.payload,
          event: event.name,
          event_id: event._id,
          correlation_id: event.correlation_id,
        }, {
          triggerType: 'event',
          sourceEventId: event._id,
          correlationId: event.correlation_id,
        });
        runs.push(run);
      } catch (err) {
        logger.warn({ workflow_id: workflow._id, err: err.name }, 'workflow_engine.event_trigger_failed');
      }
    }
    return runs;
  } catch (err) {
    logger.warn({ err: err.name }, 'workflow_engine.event_dispatch_failed');
    return [];
  }
}

async function resumeAfterApproval(approval) {
  const runs = await mongo.collection('workflow_runs');
  const run = await runs.findOne({ _id: approval.run_id });
  if (!run) return;
  const version = await loadVersion(run.workflow_id, run.version);
  if (!version) return;
  const definition = validateDefinition(version.definition);
  const node = definition.nodes.find((item) => item.id === approval.node_id);
  const approved = approval.status === 'approved';
  const next = approved && node
    ? computeDefaultNext(definition, node)
    : (node?.config?.on_reject ?? null);
  const cancelled = !next;
  await runs.updateOne(
    { _id: run._id },
    {
      $set: {
        status: cancelled ? (approved ? 'completed' : 'cancelled') : 'running',
        current_node_id: next,
        approval_decision: approval.status,
        error: cancelled && !approved ? `approval_${approval.status}` : null,
        updated_at: new Date(),
      },
      $inc: { attempt: 1 },
    },
  );
  await (await mongo.collection('workflow_executions')).updateMany(
    { run_id: run._id, node_id: approval.node_id, status: 'awaiting_approval' },
    { $set: { status: approved ? 'completed' : 'skipped', completed_at: new Date(), updated_at: new Date() } },
  );
  if (next) await executeRun(run._id);
}

function ensureDecisionHandler() {
  if (decisionRegistered) return;
  decisionRegistered = true;
  approvals.addDecisionHandler((approval) => resumeAfterApproval(approval));
}

async function listRuns({ status = '', workflowId = '', limit = 50 } = {}) {
  requireMongo();
  const filter = {};
  if (status) filter.status = String(status);
  if (workflowId) filter.workflow_id = String(workflowId);
  return (await mongo.collection('workflow_runs'))
    .find(filter)
    .sort({ started_at: -1 })
    .limit(Math.min(200, Math.max(1, Number(limit) || 50)))
    .toArray();
}

async function getRun(id) {
  requireMongo();
  return (await mongo.collection('workflow_runs')).findOne({ _id: String(id) });
}

async function listExecutions(runId) {
  requireMongo();
  return (await mongo.collection('workflow_executions'))
    .find({ run_id: String(runId) })
    .sort({ started_at: 1 })
    .limit(200)
    .toArray();
}

async function setRunStatus(id, fromStatuses, status, extra = {}) {
  requireMongo();
  const result = await (await mongo.collection('workflow_runs')).updateOne(
    { _id: String(id), status: { $in: fromStatuses } },
    { $set: { status, updated_at: new Date(), ...extra } },
  );
  if (!result.matchedCount) return null;
  return getRun(id);
}

async function pauseRun(id) { return setRunStatus(id, ACTIVE_STATUSES, 'paused'); }
async function cancelRun(id, reason = 'cancelled_by_owner') {
  return setRunStatus(id, [...ACTIVE_STATUSES, 'waiting'], 'cancelled', { error: reason });
}

async function nextAfterDelay(run) {
  const version = await loadVersion(run.workflow_id, run.version);
  if (!version) return null;
  const definition = validateDefinition(version.definition);
  const node = definition.nodes.find((item) => item.id === run.current_node_id);
  if (!node || node.type !== 'delay') return { next: run.current_node_id, isDelay: false };
  return { next: computeDefaultNext(definition, node, branchTargetIds(definition)), isDelay: true };
}

async function completeDelayedTail(run) {
  await (await mongo.collection('workflow_runs')).updateOne(
    { _id: run._id },
    {
      $set: { status: 'completed', current_node_id: null, completed_at: new Date(), updated_at: new Date() },
      $inc: { attempt: 1 },
      $unset: { resume_at: '' },
    },
  );
  await publishRunEvent('workflow.run_completed', await getRun(run._id));
}

async function resumeRun(id) {
  requireMongo();
  const run = await getRun(id);
  if (!run || !['waiting', 'paused'].includes(run.status)) return null;
  const info = await nextAfterDelay(run);
  if (info?.isDelay && run.resume_at && new Date(run.resume_at) > new Date()) {
    await (await mongo.collection('workflow_runs')).updateOne({ _id: run._id }, { $set: { status: 'waiting', updated_at: new Date() } });
    return getRun(run._id);
  }
  if (info?.isDelay && info.next === null) {
    await completeDelayedTail(run);
    return getRun(run._id);
  }
  await (await mongo.collection('workflow_runs')).updateOne(
    { _id: run._id },
    { $set: { status: 'running', current_node_id: info ? info.next : run.current_node_id, updated_at: new Date() }, $inc: { attempt: 1 }, $unset: { resume_at: '' } },
  );
  return executeRun(run._id);
}

async function retryRun(id) {
  requireMongo();
  const run = await getRun(id);
  if (!run || !['failed', 'cancelled'].includes(run.status)) return null;
  await (await mongo.collection('workflow_runs')).updateOne(
    { _id: run._id },
    { $set: { status: 'running', current_node_id: null, error: null, completed_at: null, updated_at: new Date() }, $inc: { attempt: 1 } },
  );
  return executeRun(run._id);
}

async function replayRun(id) {
  requireMongo();
  const original = await getRun(id);
  if (!original) return null;
  const now = new Date();
  const run = {
    ...original,
    _id: createId('RUN'),
    status: 'running',
    current_node_id: null,
    attempt: 0,
    approval_id: null,
    approval_decision: null,
    error: null,
    replayed_from: original._id,
    started_at: now,
    updated_at: now,
    completed_at: null,
    resume_at: null,
  };
  delete run.resume_at;
  await (await mongo.collection('workflow_runs')).insertOne(run);
  return executeRun(run._id);
}

async function recoverStaleRuns() {
  if (!mongo.isEnabled()) return 0;
  const cutoff = new Date(Date.now() - STALE_MS);
  const stale = await (await mongo.collection('workflow_runs'))
    .find({ status: 'running', updated_at: { $lte: cutoff } })
    .limit(50)
    .toArray();
  for (const run of stale) {
    await (await mongo.collection('workflow_runs')).updateOne(
      { _id: run._id, status: 'running' },
      { $set: { status: 'failed', error: 'stale_execution_recovered', completed_at: new Date(), updated_at: new Date() } },
    );
    await (await mongo.collection('workflow_executions')).updateMany(
      { run_id: run._id, status: 'running' },
      { $set: { status: 'failed', error: 'stale_execution_recovered', completed_at: new Date(), updated_at: new Date() } },
    );
  }
  return stale.length;
}

async function resumeDueRuns() {
  if (!mongo.isEnabled()) return 0;
  const due = await (await mongo.collection('workflow_runs'))
    .find({ status: 'waiting', resume_at: { $lte: new Date() } })
    .limit(20)
    .toArray();
  for (const run of due) {
    const info = await nextAfterDelay(run);
    if (info?.isDelay && info.next === null) {
      await completeDelayedTail(run);
      continue;
    }
    await (await mongo.collection('workflow_runs')).updateOne(
      { _id: run._id, status: 'waiting' },
      { $set: { status: 'running', current_node_id: info ? info.next : run.current_node_id, updated_at: new Date() }, $inc: { attempt: 1 }, $unset: { resume_at: '' } },
    );
    await executeRun(run._id);
  }
  return due.length;
}

async function dryRun(definitionInput, input = {}) {
  const definition = validateDefinition(definitionInput);
  const byId = new Map(definition.nodes.map((node) => [node.id, node]));
  const branchIds = branchTargetIds(definition);
  let context = createContext(input);
  let cursor = firstNodeId(definition, branchIds);
  const steps = [];
  let count = 0;
  try {
    while (cursor && count < MAX_STEPS) {
      count += 1;
      const node = byId.get(cursor);
      if (!node) throw new Error(`Unknown workflow node: ${cursor}`);
      const result = await executeNode(node, { _id: 'DRY-RUN', workflow_id: 'DRY-RUN' }, definition, context, { simulate: true });
      steps.push({ node_id: node.id, type: node.type, status: 'simulated', output: bound(result.output), next: result.next ?? null });
      context = result.context || context;
      cursor = result.next === null ? null : (result.next ?? computeDefaultNext(definition, node, branchIds));
    }
    if (cursor && count >= MAX_STEPS) throw new Error('Workflow exceeded maximum step limit');
    return { ok: true, simulated: true, steps, final_context: bound(context) };
  } catch (err) {
    return { ok: false, simulated: true, steps, error: String(err.message).slice(0, 300) };
  }
}

ensureDecisionHandler();

module.exports = {
  evaluateCondition, interpolate, computeDefaultNext, dryRun,
  startRun, startRunsForEvent, executeRun, resumeRun, retryRun, replayRun,
  pauseRun, cancelRun, recoverStaleRuns, resumeDueRuns,
  listRuns, getRun, listExecutions,
};
