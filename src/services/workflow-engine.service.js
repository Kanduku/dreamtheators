/**
 * Workflow Engine (Phase 2 — Event & Automation Foundation).
 * Definition CRUD, immutable versioning, draft → active lifecycle, template install.
 * Execution is delegated to workflow-executor.service.js.
 */
const { randomBytes } = require('crypto');
const mongo = require('./mongo');
const records = require('./records');
const { validateDefinition } = require('../data/workflow-schema');
const { TEMPLATES } = require('../data/workflow-templates');
const { redactSensitiveText } = require('../utils/privacy');

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function createId() {
  return `WF-${randomBytes(5).toString('hex').toUpperCase()}`;
}

function versionId(workflowId, version) {
  return `${workflowId}:v${version}`;
}

async function writeWorkflowAndVersion(workflow, definition, actor) {
  const versionDoc = {
    _id: versionId(workflow._id, workflow.version),
    workflow_id: workflow._id,
    version: workflow.version,
    definition,
    created_by: actor,
    created_at: new Date(),
  };
  try {
    await mongo.transaction(async (database, session) => {
      await database.collection('workflows').updateOne(
        { _id: workflow._id },
        { $setOnInsert: workflow },
        { upsert: true, session },
      );
      await database.collection('workflow_versions').updateOne(
        { _id: versionDoc._id },
        { $setOnInsert: versionDoc },
        { upsert: true, session },
      );
    });
  } catch (err) {
    if (err?.code !== 20 && !/Transaction numbers are only allowed/i.test(String(err?.message || '')) && err?.codeName !== 'OperationNotSupportedInTransaction') throw err;
    await (await mongo.collection('workflows')).updateOne({ _id: workflow._id }, { $setOnInsert: workflow }, { upsert: true });
    await (await mongo.collection('workflow_versions')).updateOne({ _id: versionDoc._id }, { $setOnInsert: versionDoc }, { upsert: true });
  }
  return versionDoc;
}

async function createWorkflow(input, { actor = 'owner_dashboard' } = {}) {
  requireMongo();
  const definition = validateDefinition(input?.definition || input);
  const now = new Date();
  const workflow = {
    _id: input?._id ? String(input._id).slice(0, 120) : createId(),
    name: definition.name,
    description: definition.description,
    trigger: definition.trigger,
    status: 'draft',
    version: 1,
    created_by: redactSensitiveText(actor).slice(0, 80),
    created_at: now,
    updated_at: now,
  };
  const exists = await (await mongo.collection('workflows')).findOne({ _id: workflow._id });
  if (exists) throw new Error('WORKFLOW_EXISTS');
  await writeWorkflowAndVersion(workflow, definition, workflow.created_by);
  await records.logAudit('workflow_created', { workflow_id: workflow._id, version: 1 });
  return workflow;
}

async function getWorkflow(id) {
  requireMongo();
  return (await mongo.collection('workflows')).findOne({ _id: String(id) });
}

async function listWorkflows({ status = '', limit = 50 } = {}) {
  requireMongo();
  const filter = status ? { status: String(status) } : {};
  return (await mongo.collection('workflows'))
    .find(filter)
    .sort({ updated_at: -1 })
    .limit(Math.min(200, Math.max(1, Number(limit) || 50)))
    .toArray();
}

async function updateWorkflow(id, input, { actor = 'owner_dashboard' } = {}) {
  requireMongo();
  const existing = await getWorkflow(id);
  if (!existing) return null;
  if (existing.status === 'active') {
    const err = new Error('WORKFLOW_ACTIVE_IMMUTABLE');
    err.status = 409;
    throw err;
  }
  const definition = validateDefinition(input?.definition || input);
  const nextVersion = Number(existing.version || 1) + 1;
  const now = new Date();
  const updated = {
    ...existing,
    name: definition.name,
    description: definition.description,
    trigger: definition.trigger,
    status: 'draft',
    version: nextVersion,
    updated_by: redactSensitiveText(actor).slice(0, 80),
    updated_at: now,
  };
  await (await mongo.collection('workflows')).updateOne({ _id: existing._id }, { $set: updated });
  await writeWorkflowAndVersion(updated, definition, updated.updated_by);
  await records.logAudit('workflow_version_created', { workflow_id: existing._id, version: nextVersion });
  return updated;
}

async function setStatus(id, status, auditAction) {
  requireMongo();
  const result = await (await mongo.collection('workflows')).updateOne(
    { _id: String(id), status: { $ne: 'archived' } },
    { $set: { status, updated_at: new Date() } },
  );
  if (result.matchedCount) await records.logAudit(auditAction, { workflow_id: String(id), status });
  if (!result.matchedCount) return null;
  return getWorkflow(id);
}

async function activateWorkflow(id) {
  const workflow = await getWorkflow(id);
  if (!workflow) return null;
  const version = await getVersion(workflow._id, workflow.version);
  if (!version) throw new Error('WORKFLOW_VERSION_MISSING');
  validateDefinition(version.definition);
  return setStatus(id, 'active', 'workflow_activated');
}

async function pauseWorkflow(id) { return setStatus(id, 'paused', 'workflow_paused'); }
async function archiveWorkflow(id) { return setStatus(id, 'archived', 'workflow_archived'); }

async function getVersion(workflowId, version) {
  requireMongo();
  return (await mongo.collection('workflow_versions')).findOne({ _id: versionId(String(workflowId), Number(version)) });
}

async function listVersions(workflowId) {
  requireMongo();
  return (await mongo.collection('workflow_versions'))
    .find({ workflow_id: String(workflowId) })
    .sort({ version: -1 })
    .limit(50)
    .toArray();
}

async function installTemplates() {
  requireMongo();
  let installed = 0;
  let existing = 0;
  for (const template of TEMPLATES) {
    const definition = validateDefinition(template.definition);
    const now = new Date();
    const workflow = {
      _id: template._id,
      name: definition.name,
      description: definition.description,
      trigger: definition.trigger,
      status: 'draft',
      version: 1,
      template: true,
      created_by: 'template_installer',
      created_at: now,
      updated_at: now,
    };
    const result = await (await mongo.collection('workflows')).updateOne(
      { _id: workflow._id },
      { $setOnInsert: workflow },
      { upsert: true },
    );
    if (result.upsertedCount || result.upsertedId) installed += 1; else existing += 1;
    await (await mongo.collection('workflow_versions')).updateOne(
      { _id: versionId(workflow._id, 1) },
      { $setOnInsert: { _id: versionId(workflow._id, 1), workflow_id: workflow._id, version: 1, definition, created_by: 'template_installer', created_at: now } },
      { upsert: true },
    );
  }
  return { installed, existing, total: TEMPLATES.length };
}

module.exports = {
  createWorkflow, getWorkflow, listWorkflows, updateWorkflow,
  activateWorkflow, pauseWorkflow, archiveWorkflow,
  getVersion, listVersions, installTemplates,
};
