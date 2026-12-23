/**
 * Phase 2 — Event & Automation Foundation admin routes.
 * Mounted inside src/routes/admin.js after the existing bearer auth + Mongo guard.
 */
const express = require('express');
const engine = require('../../services/workflow-engine.service');
const executor = require('../../services/workflow-executor.service');
const approvals = require('../../services/approval-engine.service');
const eventEngine = require('../../services/event-engine.service');
const { logger } = require('../../utils/logger');

const router = express.Router();

function errorResponse(res, err, fallbackCode) {
  if (err?.name === 'ZodError') {
    return res.status(400).json({ error: 'invalid_definition', details: err.issues?.map((i) => `${i.path.join('.')}: ${i.message}`) || [] });
  }
  if (err?.status === 409 || err?.message === 'WORKFLOW_ACTIVE_IMMUTABLE') return res.status(409).json({ error: 'workflow_active_immutable' });
  if (err?.message === 'WORKFLOW_NOT_FOUND') return res.status(404).json({ error: 'workflow_not_found' });
  if (err?.message === 'WORKFLOW_NOT_ACTIVE') return res.status(400).json({ error: 'workflow_not_active' });
  if (err?.message === 'WORKFLOW_CONCURRENCY_LIMIT') return res.status(429).json({ error: 'workflow_concurrency_limit' });
  if (err?.message === 'WORKFLOW_VERSION_MISSING' || err?.message === 'WORKFLOW_EXISTS') return res.status(409).json({ error: err.message.toLowerCase() });
  if (err?.message === 'DELETION_CONFIRMATION_REQUIRED') return res.status(400).json({ error: 'deletion_confirmation_required' });
  logger.error({ err: err.name, code: err.code }, `admin.${fallbackCode}`);
  return res.status(503).json({ error: fallbackCode });
}

router.get('/workflows', async (req, res) => {
  try {
    return res.json(await engine.listWorkflows({ status: typeof req.query.status === 'string' ? req.query.status : '', limit: req.query.limit }));
  } catch (err) { return errorResponse(res, err, 'workflows_unavailable'); }
});

router.post('/workflows', async (req, res) => {
  try {
    const workflow = await engine.createWorkflow(req.body);
    return res.status(201).json(workflow);
  } catch (err) { return errorResponse(res, err, 'workflow_create_failed'); }
});

router.get('/workflows/:id', async (req, res) => {
  try {
    const workflow = await engine.getWorkflow(req.params.id);
    if (!workflow) return res.status(404).json({ error: 'workflow_not_found' });
    const version = await engine.getVersion(workflow._id, workflow.version);
    return res.json({ ...workflow, definition: version?.definition || null });
  } catch (err) { return errorResponse(res, err, 'workflow_unavailable'); }
});

router.put('/workflows/:id', async (req, res) => {
  try {
    const updated = await engine.updateWorkflow(req.params.id, req.body);
    if (!updated) return res.status(404).json({ error: 'workflow_not_found' });
    return res.json(updated);
  } catch (err) { return errorResponse(res, err, 'workflow_update_failed'); }
});

router.delete('/workflows/:id', async (req, res) => {
  try {
    const archived = await engine.archiveWorkflow(req.params.id);
    if (!archived) return res.status(404).json({ error: 'workflow_not_found' });
    return res.json({ ok: true, status: archived.status });
  } catch (err) { return errorResponse(res, err, 'workflow_archive_failed'); }
});

router.get('/workflows/:id/versions', async (req, res) => {
  try {
    return res.json(await engine.listVersions(req.params.id));
  } catch (err) { return errorResponse(res, err, 'versions_unavailable'); }
});

router.post('/workflows/:id/activate', async (req, res) => {
  try {
    const workflow = await engine.activateWorkflow(req.params.id);
    if (!workflow) return res.status(404).json({ error: 'workflow_not_found' });
    return res.json(workflow);
  } catch (err) { return errorResponse(res, err, 'workflow_activation_failed'); }
});

router.post('/workflows/:id/pause', async (req, res) => {
  try {
    const workflow = await engine.pauseWorkflow(req.params.id);
    if (!workflow) return res.status(404).json({ error: 'workflow_not_found' });
    return res.json(workflow);
  } catch (err) { return errorResponse(res, err, 'workflow_pause_failed'); }
});

router.post('/workflows/:id/dry-run', async (req, res) => {
  try {
    const workflow = await engine.getWorkflow(req.params.id);
    const version = workflow ? await engine.getVersion(workflow._id, workflow.version) : null;
    const definition = req.body?.definition || version?.definition;
    if (!definition) return res.status(404).json({ error: 'workflow_not_found' });
    return res.json(await executor.dryRun(definition, req.body?.context || {}));
  } catch (err) { return errorResponse(res, err, 'dry_run_failed'); }
});

router.post('/workflows/:id/run', async (req, res) => {
  try {
    const run = await executor.startRun(req.params.id, req.body?.context || {}, {
      triggerType: 'manual',
      correlationId: req.correlationId,
    });
    return res.status(202).json(run);
  } catch (err) { return errorResponse(res, err, 'workflow_run_failed'); }
});

router.get('/workflow-runs', async (req, res) => {
  try {
    return res.json(await executor.listRuns({
      status: typeof req.query.status === 'string' ? req.query.status : '',
      workflowId: typeof req.query.workflowId === 'string' ? req.query.workflowId : '',
      limit: req.query.limit,
    }));
  } catch (err) { return errorResponse(res, err, 'workflow_runs_unavailable'); }
});

router.get('/workflow-runs/:id', async (req, res) => {
  try {
    const run = await executor.getRun(req.params.id);
    if (!run) return res.status(404).json({ error: 'workflow_run_not_found' });
    return res.json(run);
  } catch (err) { return errorResponse(res, err, 'workflow_run_unavailable'); }
});

router.get('/workflow-runs/:id/executions', async (req, res) => {
  try {
    return res.json(await executor.listExecutions(req.params.id));
  } catch (err) { return errorResponse(res, err, 'executions_unavailable'); }
});

const RUN_ACTIONS = {
  pause: () => executor.pauseRun,
  resume: () => executor.resumeRun,
  retry: () => executor.retryRun,
  cancel: () => executor.cancelRun,
  replay: () => executor.replayRun,
};

for (const [action, handler] of Object.entries(RUN_ACTIONS)) {
  router.post(`/workflow-runs/:id/${action}`, async (req, res) => {
    try {
      const run = await handler()(req.params.id);
      if (!run) return res.status(404).json({ error: 'workflow_run_not_available' });
      return res.json(run);
    } catch (err) { return errorResponse(res, err, `workflow_run_${action}_failed`); }
  });
}

router.get('/approvals', async (req, res) => {
  try {
    return res.json(await approvals.listApprovals({ status: typeof req.query.status === 'string' ? req.query.status : '', limit: req.query.limit }));
  } catch (err) { return errorResponse(res, err, 'approvals_unavailable'); }
});

router.get('/approvals/:id', async (req, res) => {
  try {
    const approval = await approvals.getApproval(req.params.id);
    if (!approval) return res.status(404).json({ error: 'approval_not_found' });
    return res.json(approval);
  } catch (err) { return errorResponse(res, err, 'approval_unavailable'); }
});

router.post('/approvals/:id/approve', async (req, res) => {
  try {
    const approval = await approvals.approve(req.params.id, { note: req.body?.note || '' });
    if (!approval) return res.status(404).json({ error: 'approval_not_found' });
    return res.json(approval);
  } catch (err) { return errorResponse(res, err, 'approval_decision_failed'); }
});

router.post('/approvals/:id/reject', async (req, res) => {
  try {
    const approval = await approvals.reject(req.params.id, { note: req.body?.note || '' });
    if (!approval) return res.status(404).json({ error: 'approval_not_found' });
    return res.json(approval);
  } catch (err) { return errorResponse(res, err, 'approval_decision_failed'); }
});

router.get('/events', async (req, res) => {
  try {
    return res.json(await eventEngine.listEvents({
      name: typeof req.query.name === 'string' ? req.query.name : '',
      status: typeof req.query.status === 'string' ? req.query.status : '',
      correlationId: typeof req.query.correlationId === 'string' ? req.query.correlationId : '',
      limit: req.query.limit,
    }));
  } catch (err) { return errorResponse(res, err, 'events_unavailable'); }
});

router.get('/outbox', async (req, res) => {
  try {
    return res.json(await eventEngine.listOutbox({ status: typeof req.query.status === 'string' ? req.query.status : '', limit: req.query.limit }));
  } catch (err) { return errorResponse(res, err, 'outbox_unavailable'); }
});

router.get('/dead-letter', async (req, res) => {
  try {
    return res.json(await eventEngine.listDeadLetters({ limit: req.query.limit }));
  } catch (err) { return errorResponse(res, err, 'dead_letter_unavailable'); }
});

router.post('/dead-letter/:id/replay', async (req, res) => {
  try {
    const replay = await eventEngine.replayDeadLetter(req.params.id);
    if (!replay) return res.status(404).json({ error: 'dead_letter_not_found' });
    return res.json(replay);
  } catch (err) { return errorResponse(res, err, 'dead_letter_replay_failed'); }
});

module.exports = router;
