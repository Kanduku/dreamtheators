# 🤖 Personal WhatsApp Assistant Bot

Node.js + Express WhatsApp Cloud API chatbot for a personal WhatsApp number. When someone messages you, the bot can:

- introduce you (**About**)
- share your **Projects / work** and links
- share your **Contact** details and socials
- collect a **"Leave a message"** note (name + contact + message) and notify you on WhatsApp

Profile details are loaded from `bot.config.json`; approved FAQ answers are in `src/data/faq.js`.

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
  data/content.js     profile/content builder
bot.config.json       YOUR profile, links, projects (edit here)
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

Required for WhatsApp: `VERIFY_TOKEN`, `WHATSAPP_TOKEN`, `PHONE_NUMBER_ID`, `APP_SECRET`.
Required for AI-generated replies: `GEMINI_API_KEY`.
The app's supported `.env` settings are listed in `.env.example`. Render's `PORT` and `NODE_ENV` are platform/runtime settings; configure secrets in the Render dashboard, not in the committed repository.

In production (`NODE_ENV=production` or `RENDER=true`) the app refuses to start if any required WhatsApp variable is missing.

## 4. Connect the webhook

- **Callback URL:** `https://YOUR-APP.onrender.com/webhook`
- **Verify token:** same value as `VERIFY_TOKEN`
- Click **Verify and save**, then subscribe to the **messages** field.
- Set the app to **Live** mode, otherwise real customer messages are not delivered.

## 5. Make it yours (important)

Edit `bot.config.json` and replace the placeholders with your real info:

- `ownerName`, `about`, `role`, `location`, `availability`
- `contact` (email / phone / website)
- `socials` and `projects`

This is the profile configuration file; `.env` is reserved for the nine settings listed in `.env.example`. The server logs a warning on startup if profile placeholders are still present.

## Conversational replies (Gemini only, professional)

The bot replies in a **warm, clear, professional voice**. Only real actions stay deterministic: the `menu` button/list, the "leave a message" flow, owner commands, and cancel. Other free-form messages are answered conversationally by **Google Gemini only**.

What it does:
- Uses the stable `gemini-3.8-flash` model consistently (no environment-based model selection or multi-model fanout).
- Low-temperature, grounded replies + approved FAQ/profile facts from `bot.config.json` and `src/data/faq.js`.
- Structured model output (JSON with `reply` + internal flags) validated in code; actions (message save, confirmations, notifications) remain code-controlled.
- English-only replies are enforced across text and interactive WhatsApp messages. If a message contains detected non-English text, the bot attempts to rewrite it in English; if that fails, it sends a fixed English fallback.
- Keeps short conversation memory (14 messages, 1 hour) + a compact per-user summary stored durably.
- Handles **voice notes** (Gemini transcription) and replies professionally.
- Human handoff on urgent requests; business-hours awareness; gentle follow-ups (24h window respected).
- Smart quick-reply chips only when relevant; sentiment-aware tone.
- Group-safe (mention-only by default).
- Privacy controls: `privacy` notice and `delete my data`.

Set only `GEMINI_API_KEY` for AI replies. The model, temperature, language policy, and timeouts are fixed in the application configuration.

Personalize identity/approved facts in `bot.config.json` and extend `src/data/faq.js` for services/pricing/policies. If the answer is not in approved info, the bot should say so and offer to pass the question to the owner.

Prompt evaluation: see `docs/prompt-eval.md` and `promptfooconfig.yaml` (Promptfoo).
## How messages are stored

When someone uses **Leave a message**, the bot:

- collects name, optional contact (email/phone, or `skip`), and the message
- saves the submission under `DATA_DIR`
- sends you a WhatsApp alert (if `OWNER_PHONE` is set and different from the sender)

On Render's free tier the local disk is wiped on redeploy. Use a persistent disk/production storage plan if submissions must survive redeploys.

## Owner commands

From the configured `OWNER_PHONE`, send these WhatsApp messages:

- `/stats` — show counters
- `/last` — show the last 5 saved messages
- `/help` — list owner commands

## Health & ops

`GET /health` returns basic status. Detailed config flags and counters are shown only outside production.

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
- Ten-digit local phone numbers use India’s country code (`91`).


## Durable storage & reliability

- **Safe ACK:** incoming webhooks are signature/payload-validated, deduped, and enqueued/persisted before returning `200`. If enqueue/persist fails, the webhook returns `503` so Meta can retry (no silent loss on restart).
- **Durable queue + retries + DLQ:** inbound messages are processed with retries/backoff using SQLite when available or a JSONL queue fallback, with dead-letter handling after repeated failures. This local queue is intended for a single instance.
- **Local state:** dedupe, rate limits, sessions, and delayed follow-ups use local storage and are not shared across instances.
- **Conversation order:** messages are partitioned by sender/conversation so one person's messages are handled in sequence using the local key queue.
- **Concurrency controls:** Gemini, WhatsApp, and queue concurrency use fixed application defaults.
- **Cost/latency control:** approved simple FAQs are answered directly in code; Gemini is used for open-ended messages.
- **Load testing:** see `loadtest/README.md` (`k6`/Artillery). Mock Gemini and WhatsApp during load tests; Promptfoo is for reply quality only.
