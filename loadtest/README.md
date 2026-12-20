# Load testing (k6 / Artillery)

These tests measure **system capacity** (queue delay, errors, latency). They are separate from Promptfoo, which tests **reply quality**.

## Safety (important)
- Mock Gemini and WhatsApp during load tests (no real API cost / no real messages).
- Do **not** point load tests at production Meta/WhatsApp endpoints.

## Option A: k6 (recommended)
1. Start the app in test mode with mocked downstreams (or a local mock server).
2. Run:
   - `k6 run loadtest/webhook.k6.js`

Env:
- `BASE_URL` (default `http://localhost:3000`)
- `APP_SECRET` (must match server `APP_SECRET` for signature)

## Option B: Artillery
- `npx artillery run loadtest/webhook.artillery.yml`

## What to watch
- HTTP 200/503 rate from `/webhook` (503 means not safely queued)
- queue depth / drain lag (logs/metrics)
- event processing latency and error rate
- Gemini/WhatsApp call counts and timeouts
- CPU/memory and Redis/DB health

Start small (1-5 rps), then ramp up gradually.
