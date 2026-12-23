# Event & Automation Foundation — Phase 2

Status: **Implemented** (2026-12-22). Additive only: existing webhook, AI, booking, campaign, and admin flows are unchanged; all new workflows install as **drafts** and never auto-activate.

## Execution contract

`AI proposes → Policy validates → Approval authorizes → Automation executes → Database records → Audit verifies`

Phase 2 delivers the policy/approval/automation/audit backbone. Phase 3 will connect Gemini proposals to this engine through a narrow delegation hook; no AI-driven workflow activation or unapproved side effects are possible in Phase 2.

## Event Engine + Transactional Outbox (`src/services/event-engine.service.js`)

- 22 typed events validated with Zod (`EVENT_SCHEMAS`): `customer.created|updated`, `booking.requested|confirmed|cancelled`, `message.received|sent|unanswered`, `followup.sent|failed`, `campaign.sent`, `handoff.started|resolved`, `consent.granted|revoked`, `expense.recorded`, `payment.recorded`, `workflow.run_completed|failed`, `approval.requested|granted|rejected`.
- `publish()` writes `business_events` + `outbox_events` in one `mongo.transaction` when supported; on MongoDB Atlas shared tiers (transaction code 20) it falls back to deterministic conditional upserts keyed by `idempotencyKey` / random UUID.
- All string payload values are redacted through `redactSensitiveText` and bounded before persistence.
- Dispatcher: `start()` polls every 500 ms when MongoDB is enabled; `claimNext()` uses a 120 s processing lease (`processing_at`), `recoverStale()` reclaims expired leases, `deliverPending()` runs handlers with 5 attempts and exponential backoff (5 s → 300 s), then writes `dead_letter_events`. `replayDeadLetter(id)` re-enqueues once.
- `src/services/event-emitter.js` wraps `publish()` in best-effort fire-and-forget for legacy paths; event failures never break existing features.

### Legacy emitters wired (additive hooks)

| Source | Events |
|---|---|
| `records.js` | `message.received`, `message.sent`, `customer.created`, `consent.granted`, `consent.revoked`, `booking.requested`, `booking.confirmed`, `booking.cancelled`, `expense.recorded`, `handoff.started`, `handoff.resolved` |
| `knowledge.js` | `message.unanswered` |
| `followup.js` | `followup.sent`, `followup.failed` |
| `src/routes/admin.js` | `campaign.sent` |
| `src/services/workflow-executor.service.js` / `approval-engine.service.js` | `workflow.run_completed`, `workflow.run_failed`, `approval.granted`, `approval.rejected` |

## Correlation IDs (`src/middleware/correlation.middleware.js`)

Mounted globally in `src/app.js` before JSON parsing. Accepts `X-Correlation-Id` matching `^[a-zA-Z0-9_.:-]+$` (max 120 chars), otherwise generates `cor-<uuid>`; echoes the value on responses and attaches `req.correlationId` to admin automation requests, events, approvals, and runs. Full observability API remains Phase 6.

## Workflow Engine (`src/services/workflow-engine.service.js` + `src/data/workflow-schema.js`)

- Zod-validated DAG definitions: `trigger` (`event`, `manual`, `schedule`), up to 30 nodes of types `condition`, `action`, `logic`, `approval`, `delay`, `parallel`.
- Allowed actions: `log_activity`, `tag_customer`, `create_followup`, `notify_owner`. There is **no** action that sends campaigns, confirms bookings, or bypasses consent.
- Immutable versioning in `workflow_versions`; active definitions cannot be edited (HTTP 409). Lifecycle: `draft → active → paused → archived`.
- 12 starter templates in `src/data/workflow-templates.js`, installed as **drafts** only by `scripts/migrations/003-workflow-templates.js` (idempotent, `--dry-run`, refuses local-only mode).

## Workflow Executor (`src/services/workflow-executor.service.js`)

- Persistent `workflow_runs` + `workflow_executions` with `idempotency_key` (`exec:<run>:<node>:<attempt>`), context binding via `{{path}}`, condition branching, inline parallel branches, variable logic, delay → waiting/resume, approval pause/resume, cancellation, retry, replay, dry-run (no side effects), stale-run recovery, and event-trigger dedupe by `source_event_id`.
- Concurrency limit: 5 active runs per workflow; max 40 steps per run; all context/values redacted and bounded.
- `resumeAfterApproval()` follows `on_reject` when defined, otherwise cancels the run; expiry cancels the run.

## Approval Engine (`src/services/approval-engine.service.js`)

- `automation_approvals` records with `risk`, bounded `payload`, `history`, `expires_at` (default 24 h, max 7 days), owner WhatsApp notification (when `OWNER_PHONE` is configured), `approve`/`reject`, expiry sweep, and audit logs via `records.logAudit`.
- Decisions emit `approval.granted` / `approval.rejected` and resume the paused run through a registered decision handler.

## Collections and indexes added (`src/services/mongo.js`)

`business_events` (`name,created_at`; `correlation_id`), `outbox_events` (`status,next_run_at,created_at`; `status,processing_at`), `dead_letter_events` (`created_at`), `workflows` (`status,updated_at`; `trigger.type,trigger.event`), `workflow_versions` (`workflow_id,version` unique), `workflow_runs` (`status,updated_at`; `workflow_id,started_at`; `source_event_id` sparse), `workflow_executions` (`run_id,started_at`; `idempotency_key` unique sparse), `automation_approvals` (`status,expires_at`; `run_id`).

`customer_activities` gained `workflow_action` type in `src/services/activities.js`.

## Admin API added (`src/routes/admin/automation.routes.js`, inherited Bearer + Mongo guard)

- Workflows: `GET/POST /workflows`, `GET/PUT/DELETE /workflows/:id`, `GET /workflows/:id/versions`, `POST /workflows/:id/activate`, `POST /workflows/:id/pause`, `POST /workflows/:id/dry-run`, `POST /workflows/:id/run`
- Runs: `GET /workflow-runs`, `GET /workflow-runs/:id`, `GET /workflow-runs/:id/executions`, `POST /workflow-runs/:id/{pause,resume,retry,cancel,replay}`
- Approvals: `GET /approvals`, `GET /approvals/:id`, `POST /approvals/:id/approve`, `POST /approvals/:id/reject`
- Events: `GET /events`, `GET /outbox`, `GET /dead-letter`, `POST /dead-letter/:id/replay`

## Startup/shutdown (`src/index.js`)

When MongoDB is enabled: `eventEngine.registerBuiltins()`, `executor.recoverStaleRuns()`, `eventEngine.start()`; `eventEngine.stop()` on shutdown. Local SQLite dev mode is untouched (no event dispatcher).

## Security considerations

- All new routes inherit `ADMIN_DASHBOARD_TOKEN` Bearer auth and production Mongo requirement; RBAC remains Phase 6.
- No workflow action can confirm bookings, send campaigns, modify consent, or approve itself.
- Active workflow definitions are immutable; owner must explicitly activate reviewed drafts.
- Approval decisions are logged in `audit_logs` with masked phones/redacted text; payloads and contexts are size-bounded and redacted.
- Event idempotency keys prevent duplicate delivery/execution on retries; dead letters require explicit replay.

## Limitations carried forward

- Single-process poll dispatcher (no Kafka/Redis); fine for the single free Render web dyno, not horizontally scaled.
- No cron expression evaluation yet: `schedule` trigger validates but is not executed by a scheduler (timers belong to existing `followup.js` / `admin.js` scheduling; schedule-triggered workflows are Phase 6/4).
- Parallel branch actions are executed inline without per-branch idempotency keys; retries of a partially failed parallel node may re-run successful branch actions.
- No RBAC, visual workflow builder, or dashboard approval inbox yet (Phases 4 & 6).
