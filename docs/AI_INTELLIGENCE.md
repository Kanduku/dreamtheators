# AI Intelligence — Phase 3

Status: **Implemented** (2026-12-22). Additive only; Gemini remains the sole AI provider; no new env vars. The execution contract is enforced: **AI proposes → Policy validates → Approval authorizes → Automation executes → Database records → Audit verifies.**

## Architecture overview

1. `business-context.service.js` is the single permission-filtered context assembler. Whitelisted reads from `customers`, `whatsapp_contacts`, `bookings`, `orders`, `conversation_messages`, `customer_notes`, `consent_records`, `user_preferences`, `system_settings`, `admin_expenses`, `human_handoffs`, and `ai_memory`; phones masked, text redacted, per-section and total caps (default 5000 chars), 30-second TTL cache. `audience: 'customer'` never sees other customers, owner notes, preferences, or settings.
2. `memory-manager.service.js` implements four layers (`profile`, `preference`, `episodic`, `semantic`) in `ai_memory` with `source`, `confidence`, `timestamp`, `expires_at`, `status` (`verified`, `proposed`, `superseded`, `deleted`), `visibility` (`private_owner`, `customer_accessible`), correction history, soft deletion, and phone-wide erasure. **AI observations are always coerced to `proposed` + `private_owner` and capped at 0.6 confidence**; only owner/customer/system facts can be `verified` or `customer_accessible`.
3. `rag-retrieval.service.js` manages versioned chunks in `rag_documents` with deterministic IDs, keyword + Gemini embedding hybrid scoring, reranking, source deduplication, `customer_accessible`/`private_owner` filters, stale-document detection on version bumps, and retrieval evaluations in `ai_evaluations`.
4. `intent-engine.service.js` layers deterministic commands → NLU (`nlu.analyze`) → context resolution → confidence → authorization → risk → agent selection → approval requirement. Prompt-injection patterns are blocked before Gemini or tool calls; Telugu/Hindi/English hints reuse existing detection.
5. `src/data/agent-registry.js` defines the Master Orchestrator + 10 declarative specialists (`customer_support`, `booking`, `sales`, `marketing`, `finance`, `knowledge`, `crm`, `automation`, `governance`, `analytics`), each with a Gemini system prompt bound to an explicit tool allowlist and hardcoded `untrusted DATA` / no-bypass rules.
6. `tool-registry.service.js` defines 11 typed tools with Zod input/output schemas, narrow permissions, risk, approval requirement, timeouts, output validation, and `ai_action_logs` + `audit_logs` entries. Forbidden tools (`confirm_booking`, `send_campaign`, `send_message`, `delete_data`, `update_consent`, `execute_sql`, `run_code`, `activate_workflow`, `publish_workflow`, `run_workflow`, `approve_self`, `modify_settings`) are rejected with 403.
7. `decision-engine.service.js` persists evidence-backed recommendations in `ai_decisions` (reason, supporting data, confidence, expected benefit labeled as an estimate, suggested action), validates proposals against policy, blocks unsupported success claims as hallucinations, and requires owner approval before executing any gated tool.
8. `ai-orchestrator.service.js` assembles context, classifies intent, selects an agent, asks Gemini (`ai.callGeminiStructured`) for a Zod-validated plan, and records a **proposal-only** decision. `respond()` is the narrow delegation hook used by `bot.js` `handleFreeform` when MongoDB is enabled; any null/error falls through to the unchanged `generateReplyLimited` path. Approval decisions flow through `approval-engine.service.js` handlers to `decision-engine.onApprovalDecision` and then `tool-registry.executeTool({ approved: true })`.

## Database changes (indexes in `src/services/mongo.js`)

- `ai_memory` (`phone,layer,status,updated_at`; `visibility,status`)
- `rag_documents` (`status,category,visibility`; `source,version` unique)
- `ai_decisions` (`created_at`; `phone,created_at` sparse)
- `ai_action_logs` (`decision_id,created_at`)
- `ai_evaluations` (`created_at`)

Migration `scripts/migrations/004-ai-knowledge-seed.js` installs approved `customer_accessible` FAQ knowledge from the existing source-of-truth `src/data/faq.js` into `rag_documents` with deterministic IDs. It is idempotent, supports `--dry-run`, and refuses local-only mode.

## Admin API added (all under `/api/admin`, inherited Bearer auth + Mongo guard)

- `GET /ai/agents`, `GET /ai/tools`, `POST /ai/assess`
- `GET /ai/decisions`, `GET /ai/decisions/:id`, `POST /ai/decisions/:id/authorize`, `POST /ai/decisions/:id/reject`, `GET /ai/actions`
- `GET/POST /ai/memory`, `POST /ai/memory/:id/correct`, `DELETE /ai/memory/:id`
- `GET /unanswered`, `POST /unanswered/:id/approve` (owner-reviewed answers become approved knowledge and reply-feedback records)
- `GET /ai/knowledge`, `POST /ai/knowledge`, `POST /ai/knowledge/retrieve`, `GET /ai/knowledge/stale`, `POST /ai/knowledge/:id/stale`
- `GET /ai/evaluations`
- `GET /ai/approvals`, `POST /ai/approvals/:id/approve`, `POST /ai/approvals/:id/reject` (shared Phase 2 approval inbox, scoped to `workflow_id: 'ai_orchestrator'`)

## Security considerations

- No unrestricted AI DB access, code execution, campaign sends, booking confirmations, consent changes, or workflow activation tools exist.
- Gemini is the only provider; structured outputs are Zod-validated, redacted, and bounded.
- Prompt injection blocks before any model/tool call and returns a refusal with human-handoff metadata.
- Hallucinated success claims ("booking confirmed", "campaign sent", "payment received", "approval granted", "data deleted") are blocked and stripped from replies.
- Estimates are explicitly labeled as unverified; AI memory assumptions are never verified or customer-visible.
- Customer replies use only verified `customer_accessible` memory; the latest customer correction takes precedence. If an orchestrator proposal has no reply, the Gemini fallback receives the same bounded, audience-filtered memory.
- Approval decisions, tool executions, memory changes, and decisions are recorded in `audit_logs` with masked phones and redacted text.
- Data-deletion governance (`governance.js`) also soft-deletes `ai_memory` and anonymizes `ai_decisions` for the erased phone.

## Limitations carried forward

- Structured Gemini calls use `gemini-3.6-flash` (configurable via `GEMINI_MODEL`) with a single bounded JSON proposal; multi-step tool loops are not yet autonomous (intentional safety trade-off).
- Gemini embeddings for RAG require `GEMINI_API_KEY`; without it, retrieval runs in lexical-only mode.
- `ai_decisions` policy checks are role/permission-based and do not yet include RBAC (Phase 6).
- No UI for AI decisions, memory, knowledge, or approvals until Phase 4.
- Phase 5 advanced analytics (forecasts, anomaly detection, segmentation, AI reports) builds on `decision-engine.buildRecommendation` and `ai_evaluations`.
