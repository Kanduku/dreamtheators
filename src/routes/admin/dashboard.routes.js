/**
 * Phase 4 — Dashboard Upgrade additive backend endpoints.
 * All inherit Bearer auth + Mongo guard from src/routes/admin.js.
 * Finance, tasks/team, reminders, and monitoring read/write only whitelisted
 * collections through audited, bounded endpoints. No approvals are bypassed.
 */
const express = require('express');
const { randomBytes } = require('crypto');
const mongo = require('../../services/mongo');
const records = require('../../services/records');
const { redactSensitiveText } = require('../../utils/privacy');
const { logger } = require('../../utils/logger');
const observability = require('../../services/observability.service');

const router = express.Router();
const OWNER_PHONE = 'owner';

function errorResponse(res, err, code, status = 400) {
  logger.warn({ err: err.name, code }, `admin.dashboard.${code}`);
  return res.status(status).json({ error: code, message: err?.message || undefined });
}

function clean(value, max = 300) {
  return redactSensitiveText(String(value ?? '')).trim().slice(0, max);
}

function clampLimit(value, fallback = 50, max = 200) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.floor(n)) : fallback;
}

async function countRows(name, filter = {}) {
  try {
    const collection = await mongo.collection(name);
    if (typeof collection?.countDocuments === 'function') return await collection.countDocuments(filter);
    if (typeof collection?.find === 'function') return (await collection.find(filter).toArray()).length;
    return 0;
  } catch {
    return 0;
  }
}

router.get('/expenses', async (req, res) => {
  try {
    const rows = await (await mongo.collection('admin_expenses'))
      .find({})
      .sort({ created_at: -1 })
      .limit(clampLimit(req.query.limit, 50))
      .toArray();
    return res.json(rows);
  } catch (err) { return errorResponse(res, err, 'expenses_unavailable', 503); }
});

router.post('/expenses', async (req, res) => {
  const amount = Number(req.body?.amount);
  const description = clean(req.body?.description, 300);
  if (!Number.isFinite(amount) || amount <= 0 || !description) {
    return res.status(400).json({ error: 'invalid_expense' });
  }
  try {
    const record = await records.createExpense({
      ownerPhone: OWNER_PHONE, amount, description,
      currency: req.body?.currency || null,
    });
    await records.logAudit('expense_created', { expense_id: record._id, amount: record.amount });
    return res.status(201).json(record);
  } catch (err) { return errorResponse(res, err, 'expense_save_failed'); }
});

router.get('/tasks', async (req, res) => {
  try {
    const filter = {};
    if (req.query.status) filter.status = String(req.query.status).slice(0, 30);
    const rows = await (await mongo.collection('saved_items'))
      .find({ ...filter, kind: 'task' })
      .sort({ created_at: -1 })
      .limit(clampLimit(req.query.limit, 100))
      .toArray();
    return res.json(rows);
  } catch (err) { return errorResponse(res, err, 'tasks_unavailable', 503); }
});

router.post('/tasks', async (req, res) => {
  const text = clean(req.body?.text, 900);
  if (!text) return res.status(400).json({ error: 'invalid_task' });
  try {
    const owner = clean(req.body?.owner, 80) || 'owner';
    const task = await records.saveItem(clean(req.body?.phone, 32) || OWNER_PHONE, text, 'task');
    if (owner !== 'owner') {
      await (await mongo.collection('saved_items')).updateOne({ _id: task._id }, { $set: { assignee: owner } });
      task.assignee = owner;
    }
    await records.logAudit('task_created', { task_id: task._id, assignee: owner });
    return res.status(201).json(task);
  } catch (err) { return errorResponse(res, err, 'task_save_failed'); }
});

router.post('/tasks/:id/done', async (req, res) => {
  try {
    const ok = await (await mongo.collection('saved_items')).updateOne(
      { _id: String(req.params.id), kind: 'task', status: 'open' },
      { $set: { status: 'done', updated_at: new Date() } },
    );
    if (!ok.matchedCount) return res.status(404).json({ error: 'task_not_found' });
    await records.logAudit('task_completed', { task_id: String(req.params.id) });
    return res.json({ ok: true });
  } catch (err) { return errorResponse(res, err, 'task_update_failed', 503); }
});

router.delete('/tasks/:id', async (req, res) => {
  try {
    const ok = await (await mongo.collection('saved_items')).deleteOne({ _id: String(req.params.id), kind: 'task' });
    if (!ok.deletedCount) return res.status(404).json({ error: 'task_not_found' });
    await records.logAudit('task_deleted', { task_id: String(req.params.id) });
    return res.json({ ok: true });
  } catch (err) { return errorResponse(res, err, 'task_delete_failed', 503); }
});

router.get('/reminders', async (req, res) => {
  try {
    const rows = await (await mongo.collection('admin_reminders'))
      .find({})
      .sort({ due_at: 1 })
      .limit(clampLimit(req.query.limit, 50))
      .toArray();
    return res.json(rows);
  } catch (err) { return errorResponse(res, err, 'reminders_unavailable', 503); }
});

router.post('/reminders', async (req, res) => {
  try {
    const reminder = await records.createReminder({
      ownerPhone: OWNER_PHONE,
      text: clean(req.body?.text, 300),
      dueAt: req.body?.due_at,
    });
    await records.logAudit('reminder_created', { reminder_id: reminder._id });
    return res.status(201).json(reminder);
  } catch (err) { return errorResponse(res, err, 'reminder_save_failed'); }
});

router.post('/reminders/:id/cancel', async (req, res) => {
  try {
    const ok = await (await mongo.collection('admin_reminders')).updateOne(
      { _id: String(req.params.id), status: 'pending' },
      { $set: { status: 'cancelled', updated_at: new Date() } },
    );
    if (!ok.matchedCount) return res.status(404).json({ error: 'reminder_not_found' });
    await records.logAudit('reminder_cancelled', { reminder_id: String(req.params.id) });
    return res.json({ ok: true });
  } catch (err) { return errorResponse(res, err, 'reminder_cancel_failed', 503); }
});

router.get('/team', async (req, res) => {
  try {
    return res.json(await (await mongo.collection('team_members'))
      .find({})
      .sort({ created_at: -1 })
      .limit(clampLimit(req.query.limit, 100))
      .toArray());
  } catch (err) { return errorResponse(res, err, 'team_unavailable', 503); }
});

router.post('/team', async (req, res) => {
  const name = clean(req.body?.name, 120);
  const role = ['owner', 'manager', 'staff'].includes(req.body?.role) ? req.body.role : 'staff';
  if (!name) return res.status(400).json({ error: 'invalid_team_member' });
  const now = new Date();
  const member = {
    _id: `TEAM-${randomBytes(5).toString('hex').toUpperCase()}`,
    name,
    role,
    phone: clean(req.body?.phone, 32) || null,
    active: req.body?.active !== false,
    created_at: now,
    updated_at: now,
  };
  try {
    await (await mongo.collection('team_members')).insertOne(member);
    await records.logAudit('team_member_created', { member_id: member._id, role });
    return res.status(201).json(member);
  } catch (err) { return errorResponse(res, err, 'team_save_failed', 503); }
});

router.patch('/team/:id', async (req, res) => {
  const patch = {};
  if (req.body?.name !== undefined) patch.name = clean(req.body.name, 120);
  if (['owner', 'manager', 'staff'].includes(req.body?.role)) patch.role = req.body.role;
  if (req.body?.active !== undefined) patch.active = Boolean(req.body.active);
  if (req.body?.phone !== undefined) patch.phone = clean(req.body.phone, 32) || null;
  if (!Object.keys(patch).length || (patch.name !== undefined && !patch.name)) {
    return res.status(400).json({ error: 'invalid_team_update' });
  }
  patch.updated_at = new Date();
  try {
    const result = await (await mongo.collection('team_members')).findOneAndUpdate(
      { _id: String(req.params.id) },
      { $set: patch },
      { returnDocument: 'after' },
    );
    const updated = result?.value || result || null;
    if (!updated) return res.status(404).json({ error: 'team_member_not_found' });
    await records.logAudit('team_member_updated', { member_id: String(req.params.id) });
    return res.json(updated);
  } catch (err) { return errorResponse(res, err, 'team_update_failed', 503); }
});

router.get('/monitoring', async (_req, res) => {
  try {
    const [events, outbox, deadLetters, workflows, activeWorkflows, runs, failedRuns, approvals, pendingApprovals, aiDecisions, aiActions, tasks] = await Promise.all([
      countRows('business_events'),
      countRows('outbox_events', { status: 'pending' }),
      countRows('dead_letter_events'),
      countRows('workflows'),
      countRows('workflows', { status: 'active' }),
      countRows('workflow_runs'),
      countRows('workflow_runs', { status: { $in: ['failed', 'cancelled'] } }),
      countRows('automation_approvals'),
      countRows('automation_approvals', { status: 'pending' }),
      countRows('ai_decisions'),
      countRows('ai_action_logs'),
      countRows('saved_items', { kind: 'task', status: 'open' }),
    ]);
    const obs = await observability.snapshot();
    return res.json({
      generated_at: obs.generated_at,
      uptime_seconds: obs.uptime_seconds,
      process: obs.process,
      events: { total: events, outbox_pending: outbox, dead_letters: deadLetters },
      workflows: { total: workflows, active: activeWorkflows, runs, failed_or_cancelled: failedRuns },
      approvals: { total: approvals, pending: pendingApprovals },
      ai: { decisions: aiDecisions, action_logs: aiActions, runtime: obs.ai },
      tasks: { open: tasks },
      queue: obs.queue,
      webhooks: obs.webhooks,
      whatsapp: obs.whatsapp,
      api: { count: obs.api.count, errors: obs.api.errors, avg_ms: obs.api.avg_ms, max_ms: obs.api.max_ms },
      storage: obs.storage,
    });
  } catch (err) { return errorResponse(res, err, 'monitoring_unavailable', 503); }
});

module.exports = router;
