/**
 * Phase 3 — AI Intelligence admin routes.
 * Mounted inside src/routes/admin.js after bearer auth + Mongo guard.
 * All proposals are policy-validated and approval-gated before any tool execution.
 */
const express = require('express');
const orchestrator = require('../../services/ai-orchestrator.service');
const decisionEngine = require('../../services/decision-engine.service');
const knowledge = require('../../services/knowledge');
const memoryManager = require('../../services/memory-manager.service');
const ragRetrieval = require('../../services/rag-retrieval.service');
const toolRegistry = require('../../services/tool-registry.service');
const approvals = require('../../services/approval-engine.service');
const { logger } = require('../../utils/logger');

const router = express.Router();

function errorResponse(res, err, fallbackCode) {
  if (err?.name === 'ZodError' || err?.status === 400) {
    return res.status(400).json({ error: err.message === 'INVALID_MEMORY' ? 'invalid_memory' : (err.message === 'INVALID_KNOWLEDGE_DOCUMENT' ? 'invalid_knowledge_document' : (err.details ? 'invalid_input' : 'bad_request')), details: err.details || err.issues?.map((i) => `${i.path.join('.')}: ${i.message}`) || [] });
  }
  if (err?.status === 403) return res.status(403).json({ error: 'forbidden' });
  if (err?.status === 404) return res.status(404).json({ error: 'not_found' });
  logger.error({ err: err.name, code: err.code }, `admin.${fallbackCode}`);
  return res.status(503).json({ error: fallbackCode });
}

router.get('/ai/agents', (req, res) => {
  try {
    return res.json(orchestrator.listAgents({ audience: 'owner' }));
  } catch (err) { return errorResponse(res, err, 'agents_unavailable'); }
});

router.get('/ai/tools', (req, res) => {
  try {
    return res.json(toolRegistry.listTools({ audience: 'owner', agentId: typeof req.query.agent_id === 'string' ? req.query.agent_id : '' }));
  } catch (err) { return errorResponse(res, err, 'tools_unavailable'); }
});

router.post('/ai/assess', async (req, res) => {
  try {
    const result = await orchestrator.assess({
      phone: req.body?.phone || '',
      message: req.body?.message || '',
      audience: 'owner',
      correlationId: req.correlationId || null,
    });
    return res.status(201).json(result);
  } catch (err) { return errorResponse(res, err, 'assessment_failed'); }
});

router.get('/ai/decisions', async (req, res) => {
  try {
    return res.json(await decisionEngine.listDecisions({
      status: typeof req.query.status === 'string' ? req.query.status : '',
      agentId: typeof req.query.agent_id === 'string' ? req.query.agent_id : '',
      phone: typeof req.query.phone === 'string' ? req.query.phone : '',
      limit: req.query.limit,
    }));
  } catch (err) { return errorResponse(res, err, 'decisions_unavailable'); }
});

router.get('/ai/decisions/:id', async (req, res) => {
  try {
    const decision = await decisionEngine.getDecision(req.params.id);
    if (!decision) return res.status(404).json({ error: 'decision_not_found' });
    return res.json(decision);
  } catch (err) { return errorResponse(res, err, 'decision_unavailable'); }
});

router.post('/ai/decisions/:id/authorize', async (req, res) => {
  try {
    const decision = await decisionEngine.authorizeDecision(req.params.id, {
      decision: 'approved',
      decidedBy: req.body?.decided_by || 'owner_dashboard',
      note: req.body?.note || '',
    });
    if (!decision) return res.status(404).json({ error: 'decision_not_found' });
    return res.json(decision);
  } catch (err) { return errorResponse(res, err, 'decision_authorization_failed'); }
});

router.post('/ai/decisions/:id/reject', async (req, res) => {
  try {
    const decision = await decisionEngine.authorizeDecision(req.params.id, {
      decision: 'rejected',
      decidedBy: req.body?.decided_by || 'owner_dashboard',
      note: req.body?.note || '',
    });
    if (!decision) return res.status(404).json({ error: 'decision_not_found' });
    return res.json(decision);
  } catch (err) { return errorResponse(res, err, 'decision_rejection_failed'); }
});

router.get('/ai/actions', async (req, res) => {
  try {
    return res.json(await toolRegistry.listActionLogs({
      decisionId: typeof req.query.decision_id === 'string' ? req.query.decision_id : '',
      limit: req.query.limit,
    }));
  } catch (err) { return errorResponse(res, err, 'actions_unavailable'); }
});

router.get('/ai/memory', async (req, res) => {
  try {
    return res.json(await memoryManager.listMemory({
      phone: typeof req.query.phone === 'string' ? req.query.phone : '',
      status: typeof req.query.status === 'string' ? req.query.status : '',
      layer: typeof req.query.layer === 'string' ? req.query.layer : '',
      limit: req.query.limit,
    }));
  } catch (err) { return errorResponse(res, err, 'memory_unavailable'); }
});

router.post('/ai/memory', async (req, res) => {
  try {
    const entry = await memoryManager.remember({ ...req.body, correlationId: req.correlationId || null });
    return res.status(201).json(entry);
  } catch (err) { return errorResponse(res, err, 'memory_write_failed'); }
});

router.post('/ai/memory/:id/correct', async (req, res) => {
  try {
    const entry = await memoryManager.correct(req.params.id, req.body || {});
    if (!entry) return res.status(404).json({ error: 'memory_not_found' });
    return res.json(entry);
  } catch (err) { return errorResponse(res, err, 'memory_correction_failed'); }
});

router.delete('/ai/memory/:id', async (req, res) => {
  try {
    const deleted = await memoryManager.forget(req.params.id, { actor: req.body?.actor || 'owner_dashboard', reason: req.body?.reason || '' });
    if (!deleted) return res.status(404).json({ error: 'memory_not_found' });
    return res.json({ ok: true });
  } catch (err) { return errorResponse(res, err, 'memory_delete_failed'); }
});

router.get('/unanswered', async (req, res) => {
  try {
    return res.json(await knowledge.listUnanswered(req.query.limit));
  } catch (err) { return errorResponse(res, err, 'unanswered_questions_unavailable'); }
});

router.post('/unanswered/:id/approve', async (req, res) => {
  const answer = typeof req.body?.answer === 'string' ? req.body.answer.trim() : '';
  if (!answer || answer.length > 900) return res.status(400).json({ error: 'invalid_approved_answer', maxLength: 900 });
  try {
    return res.json(await knowledge.approve(req.params.id, answer, 'owner_dashboard'));
  } catch (err) {
    if (/not found|already reviewed/i.test(err.message)) return res.status(404).json({ error: 'unanswered_question_not_found' });
    if (/cannot be approved because it is empty/i.test(err.message)) return res.status(409).json({ error: 'unanswered_question_empty' });
    return errorResponse(res, err, 'unanswered_question_approval_failed');
  }
});

router.get('/ai/knowledge', async (req, res) => {
  try {
    return res.json(await ragRetrieval.listDocuments({
      status: typeof req.query.status === 'string' ? req.query.status : '',
      category: typeof req.query.category === 'string' ? req.query.category : '',
      includeText: req.query.include_text === 'true',
      limit: req.query.limit,
    }));
  } catch (err) { return errorResponse(res, err, 'knowledge_unavailable'); }
});

router.post('/ai/knowledge', async (req, res) => {
  try {
    const result = await ragRetrieval.ingest(req.body || {});
    return res.status(201).json({ source: result.source, version: result.version, chunks: result.chunks });
  } catch (err) { return errorResponse(res, err, 'knowledge_ingest_failed'); }
});

router.post('/ai/knowledge/retrieve', async (req, res) => {
  try {
    return res.json(await ragRetrieval.retrieve({
      query: req.body?.query || '',
      audience: req.body?.audience === 'customer' ? 'customer' : 'owner',
      category: req.body?.category || '',
      limit: req.body?.limit,
    }));
  } catch (err) { return errorResponse(res, err, 'knowledge_retrieval_failed'); }
});

router.get('/ai/knowledge/stale', async (req, res) => {
  try {
    return res.json(await ragRetrieval.staleDocuments({ source: typeof req.query.source === 'string' ? req.query.source : '' }));
  } catch (err) { return errorResponse(res, err, 'stale_knowledge_unavailable'); }
});

router.post('/ai/knowledge/:id/stale', async (req, res) => {
  try {
    const updated = await ragRetrieval.markStale(req.params.id);
    if (!updated) return res.status(404).json({ error: 'document_not_found' });
    return res.json({ ok: true, status: 'stale' });
  } catch (err) { return errorResponse(res, err, 'stale_knowledge_failed'); }
});

router.get('/ai/evaluations', async (req, res) => {
  try {
    return res.json(await decisionEngine.listEvaluations({
      kind: typeof req.query.kind === 'string' ? req.query.kind : '',
      limit: req.query.limit,
    }));
  } catch (err) { return errorResponse(res, err, 'evaluations_unavailable'); }
});

router.get('/ai/approvals', async (req, res) => {
  try {
    const all = await approvals.listApprovals({ status: typeof req.query.status === 'string' ? req.query.status : '', limit: req.query.limit });
    return res.json(all.filter((item) => item.workflow_id === 'ai_orchestrator'));
  } catch (err) { return errorResponse(res, err, 'approvals_unavailable'); }
});

router.post('/ai/approvals/:id/approve', async (req, res) => {
  try {
    const approval = await approvals.approve(req.params.id, req.body || {});
    if (!approval || approval.workflow_id !== 'ai_orchestrator') return res.status(404).json({ error: 'approval_not_found' });
    return res.json(approval);
  } catch (err) { return errorResponse(res, err, 'approval_failed'); }
});

router.post('/ai/approvals/:id/reject', async (req, res) => {
  try {
    const approval = await approvals.reject(req.params.id, req.body || {});
    if (!approval || approval.workflow_id !== 'ai_orchestrator') return res.status(404).json({ error: 'approval_not_found' });
    return res.json(approval);
  } catch (err) { return errorResponse(res, err, 'approval_failed'); }
});

module.exports = router;
