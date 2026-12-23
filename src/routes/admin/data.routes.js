/**
 * Phase 1 — Data Foundation admin routes.
 * Mounted inside src/routes/admin.js after the existing bearer auth + Mongo guard.
 */
const express = require('express');
const customers = require('../../services/customers');
const activities = require('../../services/activities');
const governance = require('../../services/governance');
const overview = require('../../services/overview');
const settings = require('../../services/settings');
const { logger } = require('../../utils/logger');

const router = express.Router();

function phoneParam(req, res) {
  const phone = customers.normalizePhone(req.params.phone);
  if (!phone) {
    res.status(400).json({ error: 'invalid_phone' });
    return null;
  }
  return phone;
}

function errorResponse(res, err, fallbackCode) {
  if (err?.name === 'ZodError') {
    return res.status(400).json({ error: 'invalid_payload', details: err.issues?.map((i) => i.message) || [] });
  }
  if (err?.status === 400 || err?.message === 'DELETION_CONFIRMATION_REQUIRED') {
    return res.status(400).json({ error: 'deletion_confirmation_required' });
  }
  if (err?.message === 'CUSTOMER_NOT_FOUND') return res.status(404).json({ error: 'customer_not_found' });
  if (err?.message === 'Invalid phone' || err?.message === 'Invalid customer status' || err?.message === 'Invalid activity type' || err?.message === 'No valid customer fields to update' || err?.message === 'Note text is required') {
    return res.status(400).json({ error: 'invalid_request', reason: err.message });
  }
  logger.error({ err: err.name, code: err.code }, `admin.${fallbackCode}`);
  return res.status(503).json({ error: fallbackCode });
}

router.get('/overview', async (_req, res) => {
  try {
    return res.json(await overview.getOverview());
  } catch (err) {
    return errorResponse(res, err, 'overview_unavailable');
  }
});

router.get('/customers', async (req, res) => {
  try {
    const list = await customers.listCustomers({
      search: typeof req.query.search === 'string' ? req.query.search : '',
      tag: typeof req.query.tag === 'string' ? req.query.tag : '',
      status: typeof req.query.status === 'string' ? req.query.status : '',
      optedInOnly: req.query.optedInOnly === 'true',
      limit: req.query.limit,
    });
    return res.json(list);
  } catch (err) {
    return errorResponse(res, err, 'customers_unavailable');
  }
});

router.get('/customers/:phone', async (req, res) => {
  const phone = phoneParam(req, res);
  if (!phone) return undefined;
  try {
    const profile = await customers.getCustomer360(phone);
    if (!profile) return res.status(404).json({ error: 'customer_not_found' });
    return res.json(profile);
  } catch (err) {
    return errorResponse(res, err, 'customer_unavailable');
  }
});

router.patch('/customers/:phone', async (req, res) => {
  const phone = phoneParam(req, res);
  if (!phone) return undefined;
  try {
    const updated = await customers.updateCustomer(phone, req.body || {});
    if (!updated) return res.status(404).json({ error: 'customer_not_found' });
    return res.json(updated);
  } catch (err) {
    return errorResponse(res, err, 'customer_update_failed');
  }
});

router.get('/customers/:phone/notes', async (req, res) => {
  const phone = phoneParam(req, res);
  if (!phone) return undefined;
  try {
    return res.json(await customers.listCustomerNotes(phone, req.query.limit));
  } catch (err) {
    return errorResponse(res, err, 'notes_unavailable');
  }
});

router.post('/customers/:phone/notes', async (req, res) => {
  const phone = phoneParam(req, res);
  if (!phone) return undefined;
  try {
    const note = await customers.addCustomerNote(phone, req.body?.text, { actor: req.body?.actor });
    return res.status(201).json(note);
  } catch (err) {
    return errorResponse(res, err, 'note_save_failed');
  }
});

router.delete('/customers/:phone/notes/:id', async (req, res) => {
  const phone = phoneParam(req, res);
  if (!phone) return undefined;
  try {
    const removed = await customers.deleteCustomerNote(phone, req.params.id);
    if (!removed) return res.status(404).json({ error: 'note_not_found' });
    return res.json({ ok: true });
  } catch (err) {
    return errorResponse(res, err, 'note_delete_failed');
  }
});

router.get('/customers/:phone/activities', async (req, res) => {
  const phone = phoneParam(req, res);
  if (!phone) return undefined;
  try {
    return res.json(await activities.timelineFor(phone, req.query.limit));
  } catch (err) {
    return errorResponse(res, err, 'activities_unavailable');
  }
});

router.get('/customers/:phone/consent', async (req, res) => {
  const phone = phoneParam(req, res);
  if (!phone) return undefined;
  try {
    return res.json(await customers.getConsentHistory(phone, req.query.limit));
  } catch (err) {
    return errorResponse(res, err, 'consent_history_unavailable');
  }
});

router.get('/activities', async (req, res) => {
  try {
    return res.json(await activities.listActivities({
      phone: typeof req.query.phone === 'string' ? req.query.phone : '',
      type: typeof req.query.type === 'string' ? req.query.type : '',
      from: typeof req.query.from === 'string' ? req.query.from : null,
      to: typeof req.query.to === 'string' ? req.query.to : null,
      limit: req.query.limit,
    }));
  } catch (err) {
    return errorResponse(res, err, 'activities_unavailable');
  }
});

router.get('/data-requests', async (req, res) => {
  try {
    return res.json(await governance.listDataRequests({
      status: typeof req.query.status === 'string' ? req.query.status : '',
      limit: req.query.limit,
    }));
  } catch (err) {
    return errorResponse(res, err, 'data_requests_unavailable');
  }
});

router.get('/data-requests/exports/:id', async (req, res) => {
  try {
    const record = await governance.getExportRequest(req.params.id);
    if (!record) return res.status(404).json({ error: 'export_request_not_found' });
    if (!record.payload) return res.status(410).json({ error: 'export_purged' });
    res.setHeader('Content-Disposition', `attachment; filename="${record._id}.json"`);
    return res.json(record.payload);
  } catch (err) {
    return errorResponse(res, err, 'export_unavailable');
  }
});

router.post('/data-requests/export', async (req, res) => {
  const phone = customers.normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: 'invalid_phone' });
  try {
    const record = await governance.createExportRequest(phone, { requestedBy: 'owner_dashboard' });
    return res.status(201).json({ _id: record._id, status: record.status, masked_phone: record.masked_phone, created_at: record.created_at });
  } catch (err) {
    return errorResponse(res, err, 'export_failed');
  }
});

router.post('/data-requests/delete', async (req, res) => {
  const phone = customers.normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: 'invalid_phone' });
  try {
    const record = await governance.createDeletionRequest(phone, {
      confirm: req.body?.confirm === true,
      requestedBy: 'owner_dashboard',
      reason: typeof req.body?.reason === 'string' ? req.body.reason : '',
    });
    return res.json({ _id: record._id, status: record.status, masked_phone: record.masked_phone, deleted_count: record.deleted_count });
  } catch (err) {
    return errorResponse(res, err, 'deletion_failed');
  }
});

router.get('/business-profile', async (_req, res) => {
  try {
    return res.json(await settings.getBusinessProfile());
  } catch (err) {
    return errorResponse(res, err, 'profile_unavailable');
  }
});

router.put('/business-profile', async (req, res) => {
  try {
    return res.json(await settings.saveBusinessProfile(req.body));
  } catch (err) {
    return errorResponse(res, err, 'profile_save_failed');
  }
});

module.exports = router;
