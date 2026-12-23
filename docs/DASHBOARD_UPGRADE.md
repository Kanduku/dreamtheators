# Dashboard Upgrade (Phase 4)

## Architecture
Phase 4 keeps the existing Node/Express + React + MongoDB stack and adds additive dashboard capability:

- **Frontend modularization:** `frontend/src/App.js` is now a thin shell (auth, state loading, routing, shared actions). Legacy screens were extracted into `frontend/src/features/*` (`OverviewView`, `ScheduleView`, `BookingView`, `HandoffView`, `CampaignView`) with shared UI helpers in `frontend/src/features/ui.js`. Existing API calls and behaviors are preserved.
- **New command-center modules:** `CustomersView` (Customer 360), `AiView` (AI Intelligence Center), `AutomationView` (Automation Studio + execution/approval inbox), `FinanceView`, `TasksView` (tasks + team), `KnowledgeView` (RAG docs + message templates), `SecurityView` (audit + data requests), `MonitoringView` (event/outbox/dead-letter/approval/AI rollup).
- **Owner conversation controls:** `HandoffView` loads recent conversation context and sends owner-authored replies only while the WhatsApp customer-service window is open. `AiView` supports reviewing unanswered questions, saving approved answers as grounded knowledge/feedback, and inspecting/correcting per-customer memory.
- **Authenticated realtime:** `src/services/realtime.service.js` provides an SSE broker mounted at `GET /api/admin/stream` behind the same Bearer auth + Mongo guard as the rest of `/api/admin/*`. The browser uses `EventSource` and passes the dashboard token as a query token for this endpoint only (EventSource cannot set Authorization headers). Events are role-filtered, redacted, deduped by event ID, replayable via `Last-Event-ID`, and pushed from the Phase 2 event engine with a heartbeat.
- **Additive backend APIs:** `src/routes/admin/dashboard.routes.js` adds `/expenses`, `/tasks`, `/reminders`, `/team`, and `/monitoring`. Existing `/campaigns`, `/templates`, and `/audit-logs` routes remain mounted.
- **Handoff/learning APIs:** authenticated `/handoffs/:phone/conversation`, `/handoffs/:phone/reply`, `/unanswered`, and `/unanswered/:id/approve` routes enforce server-side handoff, service-window, and answer validation.

## Security
- SSE is behind the existing admin auth guard; only matching dashboard tokens are accepted. Query-token auth is limited to `/stream` to support EventSource.
- Event payloads are redacted before streaming (tokens/secrets/authorization/api keys removed; strings redacted/truncated).
- Role event catalog is enforced server-side (`owner/manager/staff`), with owner used by current dashboard bootstrap.
- New write endpoints validate input and record audit log entries (`expense_created`, `task_created/completed/deleted`, `reminder_created/cancelled`, `team_member_created/updated`).
- No booking confirmation, approval, or campaign send policy was bypassed. AI/automation actions still go through existing approval/decision endpoints.

## Data model additions
- `team_members` collection (whitelisted in `mongo.js`, indexed by `role+active`, added to mongo mock): stores basic operator records for the dashboard. Full RBAC enforcement remains Phase 6.

## Realtime behavior
- `business_event` SSE frames carry `{id,name,payload,correlation_id,actor,created_at}`.
- Client keeps a seen-ID set for dedupe and reconnects with exponential backoff.
- On reconnect, server replays recent allowed `business_events` after `Last-Event-ID` (bounded).
- Heartbeat comments (`: ping`) keep connections alive.

## Tests
- Backend: `test/phase4-dashboard-api.test.js` covers role filtering/redaction/SSE frame format, authenticated SSE replay + live push + Last-Event-ID catch-up, and new dashboard endpoints.
- Frontend: existing `App.test.js` and `api.test.js` remain passing; `useAdminStream.test.js` covers connect/dedupe/reconnect behavior.

## Limitations / next phase inputs
- Visual workflow builder is a validated JSON draft editor (server-side Zod validation, dry-run/activate/pause/versioned records already supported); a node-canvas UI can be layered on without API changes.
- Team members are stored for operations visibility; RBAC/permission enforcement is Phase 6.
- Finance is expense-ledger focused; invoice/payment reconciliation remains a later phase.
- SSE uses token query param for EventSource compatibility; production should keep HTTPS/TLS and short-lived/rotated dashboard tokens (Phase 6).
