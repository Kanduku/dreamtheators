# Advanced Intelligence (Phase 5)

## What was added
Additive, deterministic intelligence services (no autonomous side effects):

- `src/services/analytics.service.js`
  - **Demand insights:** booking volume/status, avg/day, peak day/hour, service mix, 7-day demand forecast. Forecast is labeled `Estimate (unverified)` with basis/confidence.
  - **Finance insights:** expense totals/avg/stddev, anomaly detection (`amount >= mean + 2*stddev`, requires >=4 expense points), 30-day expense projection (estimate). **Revenue forecast is explicitly unavailable** because there is no payment/invoice ledger; confirmed bookings are reported only as a demand signal.
  - **Customer insights:** heuristic segmentation (`new/active/returning/at_risk/dormant/opted_out`) from recency + booking counts; lead conversion and retention as labeled estimates.
  - **Smart follow-up timing:** rule-based recommendation. Enforces consent (`opted_in=false` => no follow-up) and quiet hours (`21:00-09:00` Asia/Kolkata, configurable via `config.businessTz`), adjusts to business-hours window. Returns estimate label/confidence/reason. Does **not** send messages.
  - **Dashboard/report:** aggregates insights; `POST /api/admin/analytics/report` stores an evidence-backed `ai_decisions` record (`agent_id=analytics`, estimate labeled) and writes an audit log.

## API endpoints (auth-guarded `/api/admin`)
- `GET /analytics/dashboard?days=30`
- `GET /analytics/demand?days=30`
- `GET /analytics/finance?days=30`
- `GET /analytics/customers?days=90`
- `GET /analytics/followup-recommendation?phone=&hasPendingBooking=&optedIn=`
- `POST /analytics/report` `{ kind, days }`

## Voice-note workflow trigger
- `EVENT_SCHEMAS` includes `voice.note_received` (`src/services/event-engine.service.js`).
- `bot.js` emits `voice.note_received` after successful voice-note transcription (best-effort, idempotent by message id when present). This allows Phase 2 workflows to trigger on voice notes.
- Realtime SSE catalog includes `voice.note_received`.

## Frontend
- `frontend/src/features/AnalyticsView.js` (“Insights”) shows demand/finance/customer estimates, anomaly signals, segmentation, follow-up recommendation, and report generation. All estimates are labeled in UI.

## Security / safety
- No booking confirmation, campaign send, consent change, or financial mutation is performed.
- Forecasts/segments are explicitly labeled estimates/heuristics with uncertainty notes; insufficient-data revenue is reported as unavailable.
- Follow-up recommendation respects opt-in and quiet hours.
- Reports are stored as decision evidence/audit records; no secrets/PII beyond masked/internal IDs.

## Tests
`test/phase5-analytics.test.js` covers deterministic math, labeled demand/finance/customer insights + anomaly signal, opt-out/quiet-hours follow-up enforcement (mocked clock), and admin endpoint auth/response.

## Limitations
- Heuristic (not ML) segmentation/forecasting; suitable as directional signals only.
- Revenue forecasting unavailable until a real payment/invoice ledger exists.
- Report content is deterministic aggregation (stored as AI decision evidence) rather than Gemini-authored narrative.
- Voice-note trigger emits event only; no autonomous workflow action without configured workflow + approvals.
