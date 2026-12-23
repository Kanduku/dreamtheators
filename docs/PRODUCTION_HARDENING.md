# Production Hardening (Phase 6)

## What was added
- **Correlation IDs / tracing:** `src/middleware/correlation.middleware.js` accepts a safe inbound `x-correlation-id` or generates `cor-<uuid>`, sets response header, and attaches `req.correlationId`. `src/app.js` applies it globally. Webhook logs include correlation ID; `queue.enqueueWhatsAppMessage` stores `correlation_id` in payload; `bot.js` log events include correlation ID from reply context.
- **Observability:** `src/services/observability.service.js` keeps bounded in-process counters/latency samples (API, webhooks, queue, WhatsApp, AI estimated tokens). `src/middleware/observability.middleware.js` records API latency/status. `whatsapp.js`/`ai.js`/`queue.js`/`webhook.js` record outcomes. `GET /api/admin/monitoring` now includes runtime observability snapshot (process, webhook/queue/whatsapp/api/ai runtime) alongside existing Mongo-backed counts.
- **Rate limiting:** `src/middleware/rate-limit.middleware.js` (bounded in-memory window limiter). Applied to `/api/admin` (120/min per IP) in addition to existing webhook verification limiter. Returns `429 {error:"rate_limited"}`.
- **Queue/backpressure visibility:** queue emits enqueued/processed/failed/dead-letter counters; monitoring exposes queue depth and dead-letter counts. The Mongo queue combines consecutive plain-text messages from one sender within a 2-second window into one reply, while retaining each message ID and transcript entry; commands, quoted messages, media, and structured events remain separate.
- **Security hardening (additive):** admin auth now sets explicit `req.adminRole/Actor` for future RBAC; correlation IDs avoid logging secrets/PII; observability stores no message bodies/phones.
- **Deployment/ops:** no new env vars. Existing env controls remain (`ADMIN_DASHBOARD_TOKEN`, `STRICT_ENV`, `MONGO_URI`, `APP_SECRET`, etc.).

## Not added (intentionally / remaining)
- No full distributed tracing backend (OpenTelemetry exporter) or external metrics sink; counters are process-local + Mongo-backed counts.
- RBAC is still owner-token based (Phase 6 kept compatibility); team-member roles are stored but not enforced as separate auth identities.
- No Mongo backup/restore automation in code (ops runbook concern); Mongo remains source of truth.
- AI cost is reported as unavailable/estimate-only (no provider billing metadata).
- In-memory rate limit is per-process (fine for single instance; use shared limiter for multi-instance scale).

## Tests
- `test/phase6-hardening.test.js`: correlation ID propagation/preservation, rate-limit 429 behavior, observability snapshot/counters.
