const express = require('express');
const analytics = require('../../services/analytics.service');
const { logger } = require('../../utils/logger');

const router = express.Router();
function error(res, err, code, status = 400) {
  logger.warn({ err: err.name, code }, `admin.analytics.${code}`);
  return res.status(status).json({ error: code, message: err?.message || undefined });
}
function days(req, fallback = 30) {
  const n = Number(req.query.days);
  return Number.isFinite(n) && n > 0 ? Math.min(365, Math.floor(n)) : fallback;
}

router.get('/analytics/dashboard', async (req, res) => {
  try { return res.json(await analytics.dashboard({ days: days(req, 30) })); }
  catch (err) { return error(res, err, 'analytics_unavailable', 503); }
});
router.get('/analytics/demand', async (req, res) => {
  try { return res.json(await analytics.demandInsights({ days: days(req, 30) })); }
  catch (err) { return error(res, err, 'demand_unavailable', 503); }
});
router.get('/analytics/finance', async (req, res) => {
  try { return res.json(await analytics.financeInsights({ days: days(req, 30) })); }
  catch (err) { return error(res, err, 'finance_unavailable', 503); }
});
router.get('/analytics/customers', async (req, res) => {
  try { return res.json(await analytics.customerInsights({ days: days(req, 90) })); }
  catch (err) { return error(res, err, 'customers_unavailable', 503); }
});
router.get('/analytics/followup-recommendation', async (req, res) => {
  try {
    return res.json(await analytics.smartFollowUpRecommendation({
      phone: String(req.query.phone || '').replace(/\D/g, ''),
      hasPendingBooking: req.query.hasPendingBooking === 'true',
      optedIn: req.query.optedIn !== 'false',
    }));
  } catch (err) { return error(res, err, 'followup_recommendation_unavailable', 503); }
});

const { randomBytes } = require('crypto');
const mongo = require('../../services/mongo');
const records = require('../../services/records');

router.post('/analytics/report', async (req, res) => {
  try {
    const days = Number(req.body?.days) > 0 ? Math.min(365, Math.floor(Number(req.body.days))) : 30;
    const kind = ['weekly', 'monthly', 'custom'].includes(req.body?.kind) ? req.body.kind : (days <= 7 ? 'weekly' : days <= 31 ? 'monthly' : 'custom');
    const dashboard = await analytics.dashboard({ days });
    const report = {
      _id: `RPT-${randomBytes(5).toString('hex').toUpperCase()}`,
      kind,
      window_days: days,
      generated_at: dashboard.generated_at,
      summary: {
        bookings: dashboard.demand.total_bookings,
        confirmed: dashboard.demand.confirmed,
        pending: dashboard.demand.pending,
        cancelled: dashboard.demand.cancelled,
        total_expenses: dashboard.finance.total_expenses,
        anomalies: dashboard.finance.anomalies.length,
        customers: dashboard.customers.total_customers,
        at_risk: dashboard.customers.segments.at_risk || 0,
        lead_conversion: dashboard.customers.lead_conversion,
        retention: dashboard.customers.retention,
      },
      demand: dashboard.demand,
      finance: dashboard.finance,
      customers: dashboard.customers,
      notes: dashboard.notes,
      estimate: true,
      label: 'Estimate (unverified) — generated from observed records only',
    };
    // Store evidence-backed AI decision record for auditability.
    if (mongo.isEnabled()) {
      await (await mongo.collection('ai_decisions')).insertOne({
        _id: report._id.replace('RPT-', 'DEC-'),
        phone: null,
        masked_phone: null,
        audience: 'owner',
        agent_id: 'analytics',
        intent: 'report',
        confidence: 0.7,
        summary: `${kind} report generated (${days} days)`,
        reason: 'Deterministic analytics aggregation with explicit estimate labels',
        evidence: [
          `bookings=${dashboard.demand.total_bookings}`,
          `total_expenses=${dashboard.finance.total_expenses}`,
          `customers=${dashboard.customers.total_customers}`,
          `anomalies=${dashboard.finance.anomalies.length}`,
        ],
        expected_benefit: 'Estimate: owner visibility into demand/finance/customer trends',
        estimate_labeled: true,
        suggested_action: null,
        risk: 'low',
        policy_status: 'validated',
        approval_required: false,
        status: 'recorded',
        needs_human_handoff: false,
        hallucination_suspected: false,
        reply: '',
        approval_id: null,
        actions: [],
        report,
        correlation_id: req.correlationId || null,
        created_at: new Date(),
        updated_at: new Date(),
      });
      await records.logAudit('analytics_report_generated', { report_id: report._id, kind, days });
    }
    return res.status(201).json(report);
  } catch (err) { return error(res, err, 'report_failed', 503); }
});

module.exports = router;
