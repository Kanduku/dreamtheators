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

## Answer any message (human chat + Gemini only)

The bot chats **like a human**. Only real actions stay deterministic: the `menu` button/list, the "leave a message" flow, owner commands, and cancel. Greetings, small talk, about/projects/contact/help, and every other free-form message are answered conversationally by **Google Gemini only** — no canned menu dumps, no "I didn't catch that" dead ends.

What it now does:
- Understands any language and mirrors script/style (including romanized Telugu/Tamil/Hinglish, e.g. `yalavunavu akadanunchi`).
- Keeps short conversation memory (14 messages, 1 hour) + a compact per-user memory saved to `data-store/ai-memory.json` across restarts.
- Handles **voice notes**: downloads audio, transcribes with Gemini, then replies naturally.
- Human handoff on urgent requests (`call me`, `urgent`, `real person`): alerts owner and asks for details.
- Business-hours/away awareness (`BUSINESS_TZ/START/END/DAYS`) so it can reply like you are asleep/away.
- Gentle follow-up after silence (respects the 24-hour WhatsApp window; uses template when needed).
- Smart quick-reply chips only when relevant (not every message).
- Sentiment-aware tone for frustrated users.
- Group-safe: in groups replies only when mentioned (configurable).

Only one thing is required: a Gemini API key in `.env` (or on Render). There is **no URL to configure** — the Gemini REST endpoint is built into `src/services/ai.js`, and no other AI provider/key is used.

```bash
GEMINI_API_KEY=<your-gemini-key>
# Optional: leave blank to auto-select (gemini-3.5-flash-lite, then gemini-3.8-flash)
# GEMINI_MODEL=
# AI_TIMEOUT_MS=15000
# AI_ENABLED=true
```

Personalize your identity in `.env` (see `.env.example`): `OWNER_NAME`, `OWNER_ROLE`, `OWNER_CITY`, `OWNER_AVAILABILITY`, contact/socials, and `OWNER_PROJECT_1/2/3` (`Name|Description|Link`). The AI prompt is built from this, so replies stay grounded in your real info and never invent details.

If `GEMINI_API_KEY` is missing or the Gemini call fails, the bot still replies with a helpful human message — no silent dead ends.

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
