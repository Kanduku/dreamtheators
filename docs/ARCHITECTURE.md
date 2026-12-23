# Dream Theatres Intelligence Platform — Architecture & Phase 0 Audit

Status: **Phase 0 — Repository Audit (no application code modified)**
Date: 2026-12-22

## 1. Scope and source of truth

Repository root: `C:\Users\rocky\Downloads\dream-theaters-whatsapp-bot`

| Path | Role |
|---|---|
| `dream-theaters-whatsapp-bot/` | Backend: Node.js/Express, WhatsApp Cloud API, Gemini, MongoDB, owner dashboard REST API |
| `frontend/` | React 19 / CRA owner dashboard (served in production from `frontend/build` by the backend) |

Git note: the workspace root `C:\Users\rocky` is a git repo that contains many unrelated files; the actual project git repo is `dream-theaters-whatsapp-bot/.git`. It has **uncommitted local work** in `src/services/bot.js` and `test/flow.test.js` (AI fallback decline handling; no nudge after human fallback). This work must be preserved untouched during all phases.

## 2. Existing architecture (verified from source)

### 2.1 Runtime and deployment

- `src/index.js`: config validation → optional Sentry → `mongo.connect()` (creates indexes, ping) → profile placeholder warning → `db.getMode()` logging → strict production check (`!mongo.isEnabled()` refuses start) → `followup.restore()` (sqlite only) → `queue.start()` → `followup.start()` → `createApp().listen(config.port)`. SIGTERM/SIGINT graceful shutdown stops queue, followup, HTTP, Mongo, SQLite.
- `src/app.js`: `helmet`, `pino-http` (redacts auth headers), `express.json({limit:'256kb', verify})` to keep `rawBody`, mounts `/api/admin` and `/webhook`, serves `frontend/build` if present, `/health`, generic 500 handler.
- `src/config.js`: `.env` via dotenv, production (`NODE_ENV=production || RENDER=true`) requires `VERIFY_TOKEN`, `WHATSAPP_TOKEN`, `PHONE_NUMBER_ID`, `APP_SECRET`, `MONGODB_URI`, `ADMIN_DASHBOARD_TOKEN`; DB fixed to `dream_theaters_bot`; `Asia/Kolkata` business hours; `gemini-3.6-flash` default, `gemini-embedding-001` for embeddings.
- `render.yaml`: single free web service, `npm install && npm --prefix ../frontend ci && npm --prefix ../frontend run build`, `npm start`, healthCheckPath `/health`.
- `Dockerfile`: `node:20-alpine`, `npm ci --omit=dev`, `node src/index.js`.
- Local fallback: `src/services/db.js` supports `node:sqlite` (`data-store/bot.db`) then JSON files in `DATA_DIR` (`./data-store`). Production must never use these for business records.

### 2.2 Webhook ingress (`src/routes/webhook.js`)

- `GET /webhook`: per-IP rate limit 30/min; `hub.verify_token === VERIFY_TOKEN` → echo `hub.challenge`.
- `POST /webhook`: `verifySignature(rawBody, X-Hub-Signature-256, APP_SECRET)` → 401; Zod payload/message validation → 400.
- Status callbacks → upsert `outbound_messages`, update `scheduled_messages.results` delivery status; 503 on persist failure.
- Incoming messages → atomic `dedupe_keys` claim (`webhook:<id>`, 5 min TTL, Mongo/SQLite/in-memory) → `queue.enqueueWhatsAppMessage(msg)` → 200 only after durable enqueue; releases claim and returns 503 on failure so Meta retries.

### 2.3 Durable queue (`src/services/queue.js`)

- Sanitizes payload (`utils/privacy`), builds `wa:<messageId>`, allocates monotonically increasing `sequence` from `webhook_sequences` inside `mongo.transaction()`, inserts into `webhook_events` (unique `_id` → duplicate safe).
- 500 ms poll; stale `processing` leases recovered after `LOCK_TTL_MS`; per-sender lease `sender_locks`; enforces no earlier pending/processing sequence for that sender; calls `bot.handleMessage(event.payload)`.
- Exponential backoff up to `MAX_ATTEMPTS = 8` → `dead` state (dead-letter in `webhook_events`; no separate collection yet).
- Local modes: SQLite `events` table or `data-store/event-queue.jsonl`.

### 2.4 Bot decision pipeline (`src/services/bot.js`, ~2100 lines)

Order of operations: reply-claim dedupe (`reply:<msg.id>`) + per-sender rate limit (12/min, 1.2 s spacing) → group mention gate → mark read → human handoff pause → ignorable classification (forwarded/promo/unsupported) → conversation context + `followup.cancel` → opt-out/privacy + fallback decline → voice transcription / image receipt or image reply → local NLU (`src/services/nlu.js`) → owner-only commands & admin requests (`/stats`, `/last`, `/pending`, `/expense`, `/remind`, `/approve`, `/booking`, etc.) → cancel/reset → urgent/negative sentiment handoff → active session state machine (`continueMessageFlow`) → high-confidence intent switch (`menu`, `appointment`, `message`, `about`, `projects`, `contact`, `help`) → `handleFreeform`.

Session flows (30 min TTL, `src/services/sessions.js`): leave-a-message (`name → contact/skip → message → confirm → finalise`), appointment request (`service/date/time + availability.checkBusyTime → name → contact → confirm → records.createBookingRequest` with `pending_owner_confirmation`), plus confirmation-gated destructive actions. Bot never confirms bookings on its own.

### 2.5 AI & knowledge (`src/services/ai.js`, `rag.js`, `memory.js`, `knowledge.js`)

- `ai.generateReply`: parallel `memory.get(phone)`, `rag.retrieve(text)`, `knowledge.approvedContext(text)` → Gemini JSON `{reply, needsClarification, suggestHumanHandoff, reason}` → sanitize/redact → `conversation_messages` + `conversation_memory` summary. Also: `transcribeAudio`, `translateToEnglish`, `localizeText(s)`, `generateImageReply`, `extractReceiptFacts`.
- `rag.js`: documents from `bot.config.json` profile, `src/data/faq.js`, `knowledge/*.md|txt`; 900-char chunks / 120 overlap; `gemini-embedding-001` 768-dim vectors cached by SHA-256 fingerprint in `rag_index` (or `data-store/rag-index.json`); cosine similarity top-4 (≥0.35) + lexical fallback. No metadata filtering, reranking, versioning, or source permissions yet.
- `knowledge.js`: `unanswered_questions` → owner `/approve` → `approved_knowledge` (transactional, never auto-published).
- `memory.js`: single-layer compact per-phone summary with 7-day TTL in `conversation_memory`.

### 2.6 Outbound & scheduler (`src/services/whatsapp.js`, `followup.js`)

- `whatsapp.js`: Graph API `/<PHONE_NUMBER_ID>/messages` with `outbound_messages` tracking, 429/5xx retries, 3800-char chunking, text/buttons/list/template/media, `downloadMedia`, `markRead`, concurrency limiter.
- `followup.js`: 1s loop in Mongo mode; `followups` (20-min unanswered nudge, cancelled on reply), `admin_reminders`, `scheduled_messages` (sequential, consent-checked `whatsapp_contacts.opted_in`, recurrence, pause/resume/retry-failed); 5 attempts then `dead`; stale `processing` recovery.

### 2.7 Data layer (`src/services/mongo.js`, `records.js`, `availability.js`, `messages.js`)

`mongo.js` whitelist of 25 collections + startup indexes: `messages`, `sessions`, `conversation_memory`, `rag_index`, `webhook_events`, `dedupe_keys`, `outbound_messages`, `followups`, `unanswered_questions`, `approved_knowledge`, `reply_feedback`, `sender_locks`, `webhook_sequences`, `saved_items`, `user_preferences`, `conversation_messages`, `orders`, `bookings`, `human_handoffs`, `admin_expenses`, `admin_reminders`, `owner_schedule`, `whatsapp_contacts`, `whatsapp_campaigns`, `scheduled_messages`, `audit_logs`, `message_templates`. `mongo.transaction()` wraps multi-doc operations (queue enqueue, knowledge approve, user data deletion).

`records.js`: reusable data-access functions for notes/tasks/preferences/conversation/orders/bookings/expenses/reminders/contacts/templates/scheduled messages/audit/handoffs/opt-out/`deleteUserData`.
`availability.js`: Zod-validated weekly busy blocks + date exceptions in `owner_schedule`, timezone-aware `checkBusyTime`.

### 2.8 Admin API (`src/routes/admin.js`)

Single bearer token auth (`ADMIN_DASHBOARD_TOKEN`, `crypto.timingSafeEqual`), 503 if token or Mongo missing. 27 endpoints: `/schedule` (GET/PUT), `/recipients` (GET/POST/import/export/DELETE), `/send` (POST), `/campaigns` (GET/POST/DELETE), `/bookings` (GET/PATCH), `/handoffs` (GET/resume), `/scheduled-messages` (GET/POST/DELETE/pause/resume/retry-failed/export), `/templates` (GET/POST/DELETE), `/audit-logs` (GET), `/preview` (POST). Business logic already lives mostly in `records.js`/`availability.js`; routes still contain some validation and send logic that should be extracted as the API grows.

### 2.9 Frontend (`frontend/`)

Single 714-line `frontend/src/App.js` with `view` state (no router): Overview, My schedule, Appointments, Conversations (handoffs), Message list (contacts + CSV import/export + compose/schedule + scheduled list). Auth: `ADMIN_DASHBOARD_TOKEN` in `sessionStorage`; `api.js` posts to `${API_ROOT}/api/admin${path}`, Bearer header. No polling, no SSE/WebSocket; manual/action-driven refresh. Plain CSS in `App.css` (design tokens, responsive sidebar → bottom nav). Tests: `App.test.js` (login render + 503 error) and `api.test.js` (URL/auth header). Package: React 19.3.1, CRA 5.0.1, webpack override 5.113.0; proxy hardcoded to `https://dreamtheators.onrender.com`.

### 2.10 Critical gaps vs. target platform

1. No customer entity / Customer 360; identity is ad-hoc `phone` strings scattered across 10+ collections.
2. No centralized business event system or transactional outbox; no workflow engine, no visual automation builder, no persistent workflow runs / approval pauses.
3. AI is single-call Gemini with one monolithic prompt; no agent orchestration, typed tool registry, permission-checked tools, 4-layer memory, RAG reranking/versioning/metadata, or AI decision history.
4. Single shared admin token; no users, roles, granular permissions, or protected append-only audit trail.
5. Observability limited to in-memory `metrics.js` counters and structured Pino logs; no correlation IDs across webhook → queue → agent → DB → outbound, no latency/token/cost tracking, no monitoring UI.
6. Real-time dashboard updates absent.
7. Profile in `bot.config.json` still has placeholders (`Your Name`, `Project One`, etc.); verified business knowledge is thin — a prerequisite for trustworthy AI recommendations.
8. Frontend is monolithic with minimal test coverage; several backend endpoints (`/campaigns`, `/templates`, `/audit-logs`) have no UI.
9. `product`/`services`/`pricing`/`payments`/`invoices`/`employees`/`tasks` domains do not exist yet; financial data currently only `admin_expenses`.

## 3. Target architecture (incremental, additive)

Core execution principle: **AI proposes → Policy validates → Approval authorizes → Automation executes → Database records → Audit verifies.**

```
WhatsApp / Dashboard / Scheduler
   │
   ▼
Express routes (auth + RBAC + Zod + correlationId)
   │
   ├── Deterministic core (preserved): webhook → dedupe → Mongo queue → bot.js sessions/owner commands
   │
   ├── Business Context Service  ──► MongoDB (single source of truth, domain collections + indexes)
   │        │
   │        ├── AI Orchestrator ──► Agent Registry (11 agents) ──► Typed Tool Registry (Zod schemas,
   │        │       │                                                permissions, risk, approval, timeout)
   │        │       └── Gemini-only LLM (routing, NLG, extraction, embeddings)
   │        ├── Memory Manager (conversational / customer / business / temporal)
   │        ├── RAG Retrieval 2.0 (hybrid + rerank + versioned + permissioned)
   │        └── Decision Engine (recommendations with evidence + uncertainty)
   │
   ├── Event Engine + Transactional Outbox ──► Workflow Engine / Executor ──► Approval Engine
   │        │                                        │
   │        └── Activity Timeline / Customer 360      └── Smart Follow-ups / WhatsApp / Reminders
   │
   └── Audit Service + Observability (correlation IDs, metrics, DLQ, health)
   │
   ▼
React Command Center (modular views + real-time updates)
```

### Guiding rules for every phase

- **Additive only**: keep all existing routes, collections, WhatsApp/Gemini integrations, and local fallback behavior for development; production remains MongoDB-only.
- **Gemini remains the only LLM**; no second provider.
- **Deterministic first**: menus, forms, confirmations, bookings, consent, and financial writes stay in code; AI may only propose via validated tool calls.
- **Reuse and extend existing collections** where fields fit (`whatsapp_contacts` → `customers`, `messages`/`bookings` → activity timeline, `audit_logs`, `rag_index`); create new domain collections only when no equivalent exists.
- **Backward-compatible auth**: `ADMIN_DASHBOARD_TOKEN` bootstraps an OWNER identity; RBAC adds roles/permissions without breaking existing Bearer clients/UI.
- **Deployable after every phase** on the same Render single-web-service setup; no Redis, BullMQ, or extra infra required.
- **Transactional safety with Atlas shared-tier awareness**: prefer idempotent upserts + conditional updates (`status: {$in: [...]}`), use `mongo.transaction()` where available with documented non-transactional fallback for outbox publication.

## 4. Proposed file layout (new files only unless noted)

```
dream-theaters-whatsapp-bot/
  docs/
    ARCHITECTURE.md                 (this file)
    AI_INTELLIGENCE.md
    AUTOMATION_ENGINE.md
    DATA_PLATFORM.md
    SECURITY.md
    API_REFERENCE.md
    IMPLEMENTATION_PROGRESS.md
  scripts/migrations/
    001-customer-backfill.js
    002-activity-backfill.js
    003-rbac-bootstrap.js
    004-outbox-indexes.js
  src/
    middleware/
      auth.middleware.js            (Bearer token / session / RBAC)
      correlation.middleware.js
      error.middleware.js
    services/
      business-context.service.js
      data-access/                  (domain repositories)
      customer-360.service.js
      activity.service.js
      event-engine.service.js
      outbox.service.js
      workflow-engine.service.js
      workflow-executor.service.js
      approval-engine.service.js
      agent-registry.service.js
      tool-registry.service.js
      ai-orchestrator.service.js
      memory-manager.service.js
      rag-retrieval.service.js
      intent-engine.service.js
      decision-engine.service.js
      financial-intelligence.service.js
      business-analytics.service.js
      audit.service.js
      data-governance.service.js
      integration-registry.service.js
      realtime.service.js           (authenticated SSE)
      observability.service.js
    routes/admin/
      overview.routes.js
      crm.routes.js
      automation.routes.js
      ai.routes.js
      finance.routes.js
      knowledge.routes.js
      security.routes.js
      monitoring.routes.js
    data/
      workflow-templates.js
      permissions.js
  test/
    <phase-specific *.test.js>
frontend/src/
  api.js                            (modified: typed helpers, SSE, error handling)
  App.js                            (modified: shell + navigation; views extracted)
  components/
  features/
    overview/  ai-center/  crm/  bookings/  finance/  automation-studio/
    tasks/  marketing/  knowledge/  security/  monitoring/
  hooks/
```

## 5. Phase-by-phase implementation plan

### Phase 0 — Repository Audit (complete with this document)
Deliverables: this architecture document + `docs/IMPLEMENTATION_PROGRESS.md`. No app code changed. Baseline test run recorded there.

### Phase 1 — Data Foundation
- Extend `mongo.js` `COLLECTIONS` whitelist and startup indexes; add `scripts/migrations/*` (idempotent, backfill-only, never delete existing records).
- Create `customers` (canonical `_id` = normalized phone, verified fields, consent, tags, classification, preferences, timestamps, provenance), `customer_notes`, `customer_activities`, `business_events`, `outbox_events`, `data_export_requests`, `data_deletion_requests`, `system_settings`, `services` (approved catalog), `tasks`, `payments`, `invoices`, `receipts`, `refunds`, `employees`, `ai_memory`, `ai_decisions`, `ai_action_logs`, `ai_evaluations`, `rag_documents`, `workflows`, `workflow_versions`, `workflow_runs`, `workflow_executions`, `workflow_schedules`, `automation_approvals`, `campaigns` (reuse/extend `whatsapp_campaigns`), `campaign_analytics`, `users`, `roles`, `permissions`, `user_sessions`, `login_history`, `dead_letter_events`, `consent_records`. Create only collections actually used by implemented features in this phase.
- Implement `customer-360.service.js`, `activity.service.js`, `data-governance.service.js`, domain repositories over `records.js` (do not rewrite `records.js`; compose it).
- Reuse `whatsapp_contacts` as the consent source of truth during migration; dual-write or map to `customers` so existing opt-outs remain authoritative.
- Admin endpoints: `GET /api/admin/customers`, `GET /api/admin/customers/:phone`, `GET /api/admin/activities`, `GET /api/admin/overview` (baseline KPIs).
- Tests: customer dedupe, relationship queries, consent propagation, `deleteUserData` covering new collections, migration idempotence.

### Phase 2 — Event & Automation Foundation
- `event-engine.service.js`: typed event catalog (all events from spec), `publish()` writes business change + `outbox_events` atomically when transactions available (idempotent conditional upsert fallback), dispatcher with idempotency key, retries/backoff, `dead_letter_events`.
- `workflow-engine.service.js` / `workflow-executor.service.js`: versioned workflow definitions (Zod-validated DAG nodes: triggers, conditions, AI, actions, logic, integration), dry-run, persistent `workflow_runs` + `workflow_executions`, sequential/parallel branches, approval pauses, cancellation, replay, recovery of stale running executions on startup, concurrency limits.
- `approval-engine.service.js`: `automation_approvals` with expiry, decision history, notification to owner (WhatsApp + dashboard).
- `workflow-templates.js`: 12 templates from the spec, installed as draft workflows (never auto-published).
- Refactor `followup.js` to publish events and optionally delegate to workflow rules while preserving existing behavior.
- Admin endpoints: `/api/admin/workflows`, `/workflows/:id/versions`, `/workflows/:id/activate`, `/workflow-runs`, `/workflow-runs/:id/{pause,resume,retry,cancel,replay}`, `/approvals`, `/approvals/:id/{approve,reject}`, `/events`, `/dead-letter`.
- Tests: event delivery, duplicate prevention, conditional branching, retries, approval pause, restart recovery, replay.

### Phase 3 — AI Intelligence
- `business-context.service.js`: single permission-filtered context assembler (customer, bookings, payments, conversation, knowledge, owner preferences) with size caps and caching.
- `memory-manager.service.js`: 4 memory layers in `ai_memory` with `source`, `confidence`, `timestamp`, `expiresAt`, `visibility` (`private_owner` vs `customer_accessible`), correction and deletion support; AI assumptions never marked `verified`.
- `rag-retrieval.service.js`: hybrid keyword + Gemini vector retrieval, metadata filters, category/permission checks, reranking, deduplication, `rag_documents` with version + approved status, stale-document detection, retrieval evaluation metrics in `ai_evaluations`.
- `intent-engine.service.js`: layered deterministic commands → NLU intent/entities → context resolution → confidence → authorization → risk → agent selection → approval requirement; Telugu/Hindi/English hints via existing NLU + Gemini.
- `tool-registry.service.js`: typed tool definitions (name, description, Zod input/output schema, required permission, risk level, approval requirement, timeout, error handling); no arbitrary DB or code execution.
- `agent-registry.service.js` + `ai-orchestrator.service.js`: Master Orchestrator + 10 specialist agents as declarative Gemini prompts bound to allowed tools; orchestrator combines results and decides human handoff; record `ai_decisions` and `ai_action_logs`.
- `decision-engine.service.js`: evidence-backed recommendations (reason, supporting data, confidence, expected benefit, suggested action; estimates labeled as such).
- Integrate into `bot.js` via a narrow delegation hook in `handleFreeform` (keep deterministic menu/session/owner-command paths intact).
- Admin endpoints: `/api/admin/ai/agents`, `/ai/decisions`, `/ai/memory`, `/ai/knowledge`, `/ai/evaluations`, `/ai/approvals`.
- Tests: agent selection, tool schema/permission enforcement, prompt injection & hallucination safeguards, memory isolation, RAG relevance.

### Phase 4 — Dashboard Upgrade
- Extract existing views from `App.js` into `features/*` modules preserving exact current behavior and API calls.
- Add new modules: Executive Overview, AI Intelligence Center, Customer CRM + Customer 360, Automation Studio (node-based visual builder with validation, draft/publish, dry-run, version history), Automation Execution Center + Approval Inbox, Finance Center, Task & Employee Management, Marketing Center, Knowledge Center, Security & Audit, Automation Monitoring.
- Add authenticated SSE (`realtime.service.js` at `/api/admin/stream`) with role-filtered events, dedupe by event ID, reconnect/backoff, and connection indicator; replace manual-only refresh with live updates while keeping refresh button.
- Expose previously unused backend endpoints (`/campaigns`, `/templates`, `/audit-logs`) in the UI.
- Tests: component tests per new module, API client tests, SSE reconnect/dedupe tests.

### Phase 5 — Advanced Intelligence
- Predictive demand/revenue estimates, expense anomaly detection, lead conversion & retention insights, customer segmentation, smart follow-up timing, voice-note workflow triggers, AI-generated weekly/monthly reports — all with explicit uncertainty labels and stored `ai_decisions` evidence.
- Tests for analytics calculations and consent/quiet-hour enforcement.

### Phase 6 — Production Hardening
- Correlation IDs end-to-end (`correlation.middleware.js` → queue event → AI tool call → outbound message).
- Observability service: API latency/errors, webhook failures, queue depth/latency, DLQ count, Gemini latency/tokens/estimated cost, RAG retrieval quality, WhatsApp delivery status, scheduler health, Mongo ping/health; `/api/admin/monitoring`.
- Circuit breakers for Gemini/WhatsApp, request timeouts, rate limits, backup + restore verification scripts (`scripts/backup.js`, `scripts/restore-check.js`), production readiness checklist, full test suite (security, integration, reliability, load).
- Deployment verification on the existing Render blueprint.

## 6. Security model

- Backend enforces permissions on every endpoint/tool; frontend visibility is never a security boundary.
- `ADMIN_DASHBOARD_TOKEN` remains the initial OWNER bootstrap key; `users`, `roles`, `permissions`, `user_sessions`, `login_history` introduce hashed per-user credentials and granular RBAC in Phase 1/4/6 without breaking existing clients.
- AI tool registry enforces required permissions, risk levels, and approval gates; AI never bypasses booking confirmation, financial modifications, data deletion, or marketing consent.
- Audit logs append-only (`audit_logs` with actor, action, target, correlationId, before/after summary); no secrets/PII in logs; `sessionStorage` remains the token store (never localStorage).

## 7. Open risks / limitations

- Render free tier is a single web dyno: in-process workers are fine only with Mongo-backed leases and crash recovery.
- MongoDB Atlas shared tiers may reject multi-document transactions; outbox must support an idempotent non-transactional path.
- `bot.config.json` placeholders must be replaced with verified business profile/services/pricing before AI can give reliable business answers.
- No payment gateway, calendar, email, or storage credentials are configured; integration adapters will be built as real, opt-in modules with status checks — never fake "connected" states.
