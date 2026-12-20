# 🤖 Personal WhatsApp Assistant Bot

Node.js + Express WhatsApp Cloud API chatbot for a personal WhatsApp number. When someone messages you, the bot can:

- introduce you (**About**)
- share your **Projects / work** and links
- share your **Contact** details and socials
- collect a **"Leave a message"** note (name + contact + message) and notify you on WhatsApp

Everything the bot says is driven by one file: `src/data/content.js`.

```
src/
  index.js            starts the server
  app.js              Express app (/, /health, /webhook)
  config.js           env vars
  routes/webhook.js   GET verify-token handshake + POST message handler
  services/bot.js     intent routing + "leave a message" flow + owner commands
  services/ai.js      optional AI fallback (answers any free-form message)
  services/whatsapp.js  send text / buttons / lists via Graph API (retry + chunking)
  services/messages.js  saves message submissions
  services/sessions.js  small persisted session store (30 min TTL)
  services/metrics.js   in-memory counters
  data/content.js     YOUR profile, links, projects, wording (edit here)
  utils/format.js     helpers (log masking)
test/*.test.js        npm test
.github/workflows/ci.yml  CI (lint + test + secret scan)
```

## 1. Run locally

```bash
npm install
cp .env.example .env      # fill in the values
npm start                 # http://localhost:3000
npm test                  # unit tests
npm run check             # syntax + secret scan + tests
```

Expose it to Meta while developing: `npx ngrok http 3000` and use the https URL.

## 2. Meta / WhatsApp setup

1. developers.facebook.com → your app → **WhatsApp → API Setup**: copy the **Phone number ID** → `PHONE_NUMBER_ID`.
2. Create a permanent token: Business Settings → **System users** → add user → assign your app + WhatsApp account → generate token with `whatsapp_business_messaging` and `whatsapp_business_management` → `WHATSAPP_TOKEN`.
3. App Settings → Basic → **App secret** → `APP_SECRET`.
4. Choose any `VERIFY_TOKEN` string. Webhook signatures are enforced: requests without a valid `X-Hub-Signature-256` get 401.
5. Set `GRAPH_VERSION` to a version Meta still supports (for example `v25.0`).

## 3. Deploy

**Render (free):** push this folder to GitHub → New → Web Service (or Blueprint, it reads `render.yaml`) → set the env vars → deploy.

Required env vars: `VERIFY_TOKEN`, `WHATSAPP_TOKEN`, `PHONE_NUMBER_ID`, `APP_SECRET`.
Optional: `GRAPH_VERSION`, `OWNER_PHONE`, `DATA_DIR`, `MESSAGE_WEBHOOK_URL`, `DEFAULT_COUNTRY_CODE`, `HEALTH_TOKEN`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `AI_TIMEOUT_MS`, `AI_ENABLED`.

In production (`NODE_ENV=production` or `RENDER=true`) the app refuses to start if any required var is missing. Set `STRICT_CONFIG=false` only as a temporary override.

## 4. Connect the webhook

- **Callback URL:** `https://YOUR-APP.onrender.com/webhook`
- **Verify token:** same value as `VERIFY_TOKEN`
- Click **Verify and save**, then subscribe to the **messages** field.
- Set the app to **Live** mode, otherwise real customer messages are not delivered.

## 5. Make it yours (important)

Edit `src/data/content.js` and replace the placeholders with your real info:

- `ownerName`, `about`, `role`, `location`, `availability`
- `contact` (email / phone / website)
- `socials` and `projects`

This is the only file you need to change to personalize the bot. The server logs a warning on startup if placeholders are still present.

## Conversational replies (Gemini only, professional)

The bot replies in a **warm, clear, professional voice**. Only real actions stay deterministic: the `menu` button/list, the "leave a message" flow, owner commands, and cancel. Other free-form messages are answered conversationally by **Google Gemini only**.

What it does:
- Uses **one configured Gemini model** (`GEMINI_MODEL`) consistently (no multi-model fanout). Default: `gemini-2.0-flash` (set this deliberately to the strongest stable model available to your account).
- Low-temperature, grounded replies (`AI_TEMPERATURE=0.2` default) + approved FAQ/profile facts from `src/data/content.js` and `src/data/faq.js`.
- Structured model output (JSON with `reply` + internal flags) validated in code; actions (message save, confirmations, notifications) remain code-controlled.
- English-only by default (`REPLY_LANGUAGE_MODE=english_only`); set `REPLY_LANGUAGE_MODE=mirror_customer` to mirror customer language when you want that behavior.
- Keeps short conversation memory (14 messages, 1 hour) + a compact per-user summary stored durably.
- Handles **voice notes** (Gemini transcription) and replies professionally.
- Human handoff on urgent requests; business-hours awareness; gentle follow-ups (24h window respected).
- Smart quick-reply chips only when relevant; sentiment-aware tone.
- Group-safe (mention-only by default).
- Privacy controls: `privacy` notice and `delete my data`.

```bash
GEMINI_API_KEY=<your-gemini-key>
GEMINI_MODEL=gemini-2.0-flash   # choose a stable model available to your account
AI_TEMPERATURE=0.2
REPLY_LANGUAGE_MODE=english_only
AI_TIMEOUT_MS=15000
AI_ENABLED=true
```

Personalize identity/approved facts in `.env` (`OWNER_*`, projects) and extend `src/data/faq.js` for services/pricing/policies. If the answer is not in approved info, the bot should say so and offer to pass the question to the owner.

Prompt evaluation: see `docs/prompt-eval.md` and `promptfooconfig.yaml` (Promptfoo).
## How messages are stored

When someone uses **Leave a message**, the bot:

- collects name, optional contact (email/phone, or `skip`), and the message
- saves the submission to `DATA_DIR/messages.jsonl` (and to `MESSAGE_WEBHOOK_URL` if set)
- sends you a WhatsApp alert (if `OWNER_PHONE` is set and different from the sender)

On Render's free tier the local disk is wiped on redeploy, so set `MESSAGE_WEBHOOK_URL` to mirror messages to an external store (Make/n8n/Google Sheets/database webhook).

## Owner commands

From the configured `OWNER_PHONE`, send these WhatsApp messages:

- `/stats` — show counters
- `/last` — show the last 5 saved messages
- `/help` — list owner commands

## Health & ops

`GET /health` returns basic status. For detailed config flags + counters, set `HEALTH_TOKEN` and call with `Authorization: Bearer <token>` (or `?token=`). In non-production mode details are shown without a token.

The bot includes: per-sender rate limiting (no silent drops), webhook signature verification, duplicate-message dedupe, structured logs (no message bodies/PII beyond masked phones), and counters (`messagesIn`, `messagesHandled`, `messages`, `messageFlowCompleted`, `messageFlowAbandoned`, `rateLimited`, `deliveryFailures`, `apiFailures`, `aiReplies`, `aiFailures`).

Reliability rules: if an interactive menu/button send fails, the bot automatically falls back to a plain-text reply instead of going silent. If an unexpected error occurs while handling a message, the bot still sends a generic recovery reply.

## Test the hello_world template

Fill `WHATSAPP_TOKEN` and `PHONE_NUMBER_ID` in `.env`, then run:

```bash
npm run send-template
```

## Limits to know about

- The bot can only send free-form replies within 24 hours of the user's last message; to message first you need approved templates.
- Conversation state is in memory / a small local file (30-minute timeout).
- `DEFAULT_COUNTRY_CODE` defaults to `91` (India) for 10-digit numbers; change it if needed.


## Durable storage & reliability

- **Safe ACK:** incoming webhooks are signature/payload-validated, deduped, and enqueued/persisted before returning `200`. If enqueue/persist fails, the webhook returns `503` so Meta can retry (no silent loss on restart).
- **Durable queue + retries + DLQ:** inbound messages are processed with retries/backoff. With `REDIS_URL`, BullMQ is used (recommended for multi-instance) and exhausted jobs go to a dead-letter queue (`wa-events-dlq`). Without Redis, a durable local queue is used (SQLite `node:sqlite` when available, JSONL fallback) with dead-letter file/status after max attempts.
- **Stateless/shared state (Redis mode):** dedupe, rate limits, sessions, and delayed follow-ups are shared across instances. Local mode stores state durably on disk (single-instance).
- **Conversation order:** messages are partitioned by sender/conversation so one person's messages are handled in sequence (Redis lock + local key queue).
- **Concurrency controls:** Gemini and WhatsApp calls are limited (`AI_CONCURRENCY`, `WA_SEND_CONCURRENCY`); queue worker concurrency is controlled (`QUEUE_CONCURRENCY`).
- **Cost/latency control:** approved simple FAQs are answered directly in code; Gemini is used for open-ended messages.
- **Load testing:** see `loadtest/README.md` (`k6`/Artillery). Mock Gemini and WhatsApp during load tests; Promptfoo is for reply quality only.
