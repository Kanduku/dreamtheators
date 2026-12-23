# 🤖 Personal WhatsApp Assistant Bot

Node.js + Express WhatsApp Cloud API chatbot for a personal WhatsApp number. When someone messages you, the bot can:

- introduce you (**About**)
- share your **Projects / work** and links
- share your **Contact** details and socials
- collect a **"Leave a message"** note (name + contact + message) and notify you on WhatsApp
- collect an appointment request and preferred time, then ask the owner to confirm it (the bot does not book or confirm appointments)
- route About, Projects, Contact, and Help menu selections to their matching response; sample project placeholders are not shown to users
- look up a user's saved notes, tasks, preferences, conversation history, order status, and booking status from MongoDB
- save notes, tasks, preferences, booking requests, and human handoffs; sensitive/destructive actions require confirmation
- provide owner-only personal-assistant features for expense logging, receipt review, reminders, open tasks, and pending/unanswered summaries

Profile details are loaded from `bot.config.json`; approved FAQ answers are in `src/data/faq.js`. Additional approved reference material can be added as Markdown or text files in `knowledge/`.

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
npm run evaluate:nlu      # intent precision/recall on labeled NLU examples
npm run check             # syntax + secret scan + tests
```

The NLU evaluation examples in `test/fixtures/nlu-evaluation.json` are regression cases, not a measure of real-customer accuracy. `npm run evaluate:nlu` reports the current classifier and a candidate shadow classifier side by side; the candidate does not control live routing. Promotion is blocked until the candidate improves on at least 30 owner-reviewed holdout examples, has at least five cancellation and negation examples, does not materially regress supported intents, and has no cancellation false positives. The script exits nonzero while the gate is not eligible; this is expected before enough reviewed data exists.

The owner-only `/stats` command includes classifier version and aggregate conversation outcomes. One in four low-confidence or disagreeing messages is deterministically sampled into a redacted review queue, capped at 200 pending cases and automatically expired after 30 days. Owners can inspect it with `/nlu-review`, label cases with `/nlu-label <ID> <intent>`, and export reviewed/redacted examples with `/nlu-reviewed [offset]` (page size five; next offset is included). Each reviewed case is assigned deterministically to a train or holdout split. Add only reviewed examples to the offline fixture; keep holdout examples out of rule tuning and never copy raw customer identifiers.

Appointment dates are resolved in `BUSINESS_TIMEZONE` (default `Asia/Kolkata`). Date-only requests ask for a time, ambiguous weekdays ask whether the user means this or next week, and ambiguous hours ask for AM/PM. The flow supports time/date ranges, day exclusions, broad time windows, and corrections while tracking customer-provided slot certainty separately; appointment requests still require owner confirmation. Location answers distinguish the owner's listed profile location from live location, which the bot cannot access. Cancellation requests, hypotheticals, negations, and already-completed cancellations are routed separately.

### Owner dashboard

The React owner dashboard lives in the sibling `frontend/` directory. Set a random `ADMIN_DASHBOARD_TOKEN` of at least 32 characters in the backend `.env` and configure the same secret in your production environment. Production startup requires both this token and `MONGODB_URI`. Dashboard APIs require that key as a bearer token and HTTPS in production; the UI keeps it only in the current browser tab. Do not put the key in frontend environment variables or source control.

Run the backend and frontend in separate terminals:

```bash
# Terminal 1, from this backend directory
npm start

# Terminal 2, from the frontend directory
npm start
```

The frontend runs at `http://localhost:3001` and proxies `/api/admin` to `https://dreamtheators.onrender.com`. To use a local backend during development, set the frontend `proxy` in `frontend/package.json` to `http://localhost:3000` and start the backend separately. To serve the UI from the backend instead, build it with `npm run build` in `frontend/`; the backend serves `frontend/build` when that folder exists.

The dashboard stores weekly busy periods and date exceptions in MongoDB, checks those periods before collecting appointment requests, and lets the owner review/confirm requests or resume conversations paused for human handoff. It also supports adding consent-confirmed WhatsApp contacts and sending one message to up to 25 selected contacts at a time; delivery is individual and sequential, and recipients can be removed from the send list. Only contacts explicitly marked as opted in by the dashboard can be messaged. Unblocked times are not treated as confirmed availability.
Contact numbers must include their international calling code when sent to WhatsApp. The dashboard accepts a 10-digit Indian local number, stores it as `contact`, and adds `91` to the separate `phone` value used for sending. Local-only 10-digit legacy contacts must be re-added through the dashboard before they can be messaged.

Expose it to Meta while developing: `npx ngrok http 3000` and use the https URL.

## 2. Meta / WhatsApp setup

1. developers.facebook.com → your app → **WhatsApp → API Setup**: copy the **Phone number ID** → `PHONE_NUMBER_ID`.
2. Create a permanent token: Business Settings → **System users** → add user → assign your app + WhatsApp account → generate token with `whatsapp_business_messaging` and `whatsapp_business_management` → `WHATSAPP_TOKEN`.
3. App Settings → Basic → **App secret** → `APP_SECRET`.
4. Choose any `VERIFY_TOKEN` string. Webhook signatures are enforced: requests without a valid `X-Hub-Signature-256` get 401.
5. Set `GRAPH_VERSION` to a version Meta still supports (for example `v25.0`).

## 3. Deploy

**Render (free):** deploy the backend with the sibling `frontend/` directory included in the repository → New → Web Service (or Blueprint, it reads `render.yaml`) → set the env vars → deploy. The build command installs/builds the React dashboard and the backend serves it from `/`.

Required for WhatsApp: `VERIFY_TOKEN`, `WHATSAPP_TOKEN`, `PHONE_NUMBER_ID`, `APP_SECRET`.
Required for AI-generated replies: `GEMINI_API_KEY`.
Required in production: `MONGODB_URI` (the MongoDB Atlas connection URI) and `ADMIN_DASHBOARD_TOKEN` (a long random secret for owner-only dashboard access). The app creates/uses the fixed `dream_theaters_bot` database and its `webhook_events`, `dedupe_keys`, `messages`, `sessions`, `conversation_memory`, `rag_index`, `outbound_messages`, `followups`, `unanswered_questions`, `reply_feedback`, `approved_knowledge`, and owner dashboard collections. Configure secrets in Render's environment settings; do not commit credentials.
The app's supported `.env` settings are listed in `.env.example`. Render's `PORT` and `NODE_ENV` are platform/runtime settings; configure secrets in the Render dashboard, not in the committed repository.

Render should keep these existing variables:

- Secrets: `VERIFY_TOKEN`, `WHATSAPP_TOKEN`, `PHONE_NUMBER_ID`, `APP_SECRET`, `GEMINI_API_KEY`, `MONGODB_URI`, `ADMIN_DASHBOARD_TOKEN`
- Non-secret settings: `GRAPH_VERSION=v25.0`, `GEMINI_MODEL=gemini-3.6-flash`, `AI_ENABLED=true`, `AI_TIMEOUT_MS=15000`
- Optional: `OWNER_PHONE`

`PORT` and `NODE_ENV` are managed by Render. `DATA_DIR` is only for local fallback storage. Do not configure Redis, BullMQ, or separate MongoDB username/password variables.

In production (`NODE_ENV=production` or `RENDER=true`) the app refuses to start if any required WhatsApp variable or `MONGODB_URI` is missing, and verifies MongoDB connectivity and indexes before accepting requests.

## 4. Connect the webhook

- **Callback URL:** `https://YOUR-APP.onrender.com/webhook`
- **Verify token:** same value as `VERIFY_TOKEN`
- Click **Verify and save**, then subscribe to the **messages** field. WhatsApp delivery receipts arrive through this webhook; scheduled-recipient delivery details are recorded after the matching message is accepted and a status callback is received.
- Set the app to **Live** mode, otherwise real customer messages are not delivered.
- After sending a real test message to the WhatsApp number, Render logs should show `webhook.payload_received` with message/status counts. `webhook.bad_signature` means `APP_SECRET` does not match the Meta app; no webhook log means Meta is not delivering to this callback URL or the WhatsApp Business Account is not subscribed.

## 5. Make it yours (important)

Edit `bot.config.json` and replace the placeholders with your real info:

- `ownerName`, `about`, `role`, `location`, `availability`
- `contact` (email / phone / website)
- `socials` and `projects`
- Optional `services`, `packages`, and `pricing` values. Add only verified offerings and prices; these fields also ground service/package entity extraction and multi-part pricing replies.

This is the profile configuration file; `.env` is reserved for the settings listed in `.env.example`. The server logs a warning on startup if profile placeholders are still present.

## Conversational replies (Gemini, professional)

The bot replies in a **warm, clear, professional voice**, matching the user's language and tone. Greetings and simple profile/contact questions get direct replies; open-ended questions are answered conversationally by **Google Gemini**.

What it does:
- Uses Google Gemini only. The default live model is `gemini-3.6-flash`; `GEMINI_MODEL` may override it. The Gemini endpoint stays fixed in code.
- Uses Gemini embeddings (`gemini-embedding-001`) for semantic search across profile details, FAQs, and `knowledge/` documents. Content is chunked, indexed, ranked by cosine similarity, and only relevant chunks are added to the answer prompt. A lexical fallback is used if embedding search is unavailable.
- Answers general questions from model knowledge; owner-specific answers must be supported by retrieved documents. The bot does not search the live internet.
- Runs versioned local normalization/tokenization and NLU for intent, confidence, sentiment, urgency, multilingual signals, configured offerings, and common entities. High-impact cancellations distinguish explicit requests from hypotheticals, negations, and completed actions. Entity values remain local and are not logged as NLU metadata.
- Uses Gemini as the NLG layer to write a concise, structured answer in the user's latest language. Replies are validated and sensitive details are redacted before sending.
- Embeddings are cached as `DATA_DIR/rag-index.json`; a source fingerprint causes the index to rebuild when profile, FAQ, or knowledge files change.
- Strict structured model output (JSON with a reply and correctly typed internal flags) is validated in code; malformed output abstains to the safe fallback. Actions (message save, confirmations, notifications) remain code-controlled.
- Fixed replies and interactive menu/button text are localized to the user's language when Gemini is available.
- Uses one recent-turn source for AI conversation history: stored messages are passed as native Gemini user/model turns with speaker and relative-time markers. Repeated text is preserved; message IDs, not message text, identify duplicates. Context is bounded by dropping whole turns rather than truncating message content. MongoDB conversation messages expire after 30 days by default.
- Handles **voice notes** (Gemini transcription) and replies in the user's language. Owner alerts contain a clearly labeled English translation.
- Human handoff on urgent requests; business-hours awareness; gentle follow-ups (24h window respected).
- Smart quick-reply chips only when relevant; sentiment-aware tone.
- Group-safe (mention-only by default).
- Privacy controls: `privacy` notice and `delete my data`.

Set `GEMINI_API_KEY` for AI replies and `MONGODB_URI` for persistence. `GEMINI_MODEL` defaults to `gemini-3.6-flash`; `AI_ENABLED` and `AI_TIMEOUT_MS` are optional existing settings. Only the Mongo URI is needed; do not configure separate username/password variables.

Run `npm run check:mongodb` locally to verify Atlas connectivity and permissions. This command reports the database name but never prints the connection URI.

MongoDB stores webhook events and dedupe keys, message submissions, active sessions, compact conversation memory, RAG embeddings, outbound message statuses, scheduled follow-ups, unanswered questions, and owner-approved knowledge. Production uses a MongoDB queue with retry/backoff, dead-letter state, and sender ordering. Existing local message records are not automatically uploaded.

The assistant checks MongoDB before answering record-related questions. Users can request saved notes/tasks, preferences, recent conversation history, order status, and booking status; they can also save notes/tasks or preferences. The bot does not invent missing records or claim an action succeeded unless the database confirms it. Booking cancellation, task completion, record deletion, and personal-data deletion require confirmation.

Personalize identity/approved facts in `bot.config.json`, extend `src/data/faq.js` for services/pricing/policies, or add focused `.md` / `.txt` documents under `knowledge/`. If an owner-specific answer is not in retrieved information, the bot should say so and offer to pass the question to the owner. Never add secrets or private customer information to the knowledge base.

Prompt evaluation: see `docs/prompt-eval.md` and `promptfooconfig.yaml` (Promptfoo).
## How messages are stored

When someone uses **Leave a message**, the bot:

- collects name, optional contact (email/phone, or `skip`), and the message
- saves the submission in MongoDB in production (or local storage during development)
- sends you a WhatsApp alert (if `OWNER_PHONE` is set and different from the sender)

Render's local disk can be wiped on redeploy; production records and queue state are stored in MongoDB.

## Owner commands

From the configured `OWNER_PHONE`, send these WhatsApp messages:

- `/stats` — show counters
- `/last` — show the last 5 saved messages
- `/pending` — summarize open tasks, pending reminders, unanswered questions, and new messages
- `/expense <amount> on <description>` or `Spent <amount> on <description>` — log an expense; the bot asks for missing details
- `/expenses` — list recent expenses, without combining different or unspecified currencies
- `/remind <task> <date and time>` or `Remind me to <task> <date and time>` — create a reminder
- `/reminders` — list pending reminders
- `/reminder <ID> cancel` — cancel a reminder after confirmation
- `/notes` and `/tasks` — list saved notes and open tasks; natural-language note/task saves are also supported
- Send a receipt image to review its visible amount and purchase description; confirm before the expense is saved
- `/unanswered` — review unclear/unanswered questions
- `/approve <ID> | <English answer>` — approve a grounded answer (never auto-published)
- `/help` — list owner commands

These admin actions are restricted to `OWNER_PHONE`. Customer messages cannot create or view owner expenses/reminders. Receipt extraction does not save anything unless the owner confirms the displayed details. Reminder dates and times use the app's configured business timezone (`Asia/Kolkata`).

## Health & ops

`GET /health` returns basic status. Detailed config flags and counters are shown only outside production.

The bot includes: per-sender rate limiting (no silent drops), webhook signature verification, duplicate-message dedupe, structured logs (no message bodies/PII beyond masked phones), and counters (`messagesIn`, `messagesHandled`, `messages`, `messageFlowCompleted`, `messageFlowAbandoned`, `rateLimited`, `deliveryFailures`, `apiFailures`, `aiReplies`, `aiFailures`).

Reliability rules: webhook ACKs happen only after durable enqueue; failures return `503` so Meta can retry. Gemini failures are logged with safe status/code details and use an English fallback. WhatsApp send/read failures log status and reason. Processing failures are retried with exponential backoff; repeated failures become dead-letter events.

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
- **Durable queue + retries + dead-letter:** MongoDB stores pending/processing/done/dead events, attempts, scheduling, and errors.
- **Shared state:** dedupe, sessions, outbound status, and follow-ups use MongoDB in production.
- **Conversation order:** MongoDB sender leases and sequence numbers serialize messages from the same sender.
- **Concurrency controls:** bounded Gemini and WhatsApp concurrency plus a bounded MongoDB queue worker.
- **Cost/latency control:** approved simple FAQs are answered directly in code; Gemini is used for open-ended messages.
- **Load testing:** see `loadtest/README.md` (`k6`/Artillery). Mock Gemini and WhatsApp during load tests; Promptfoo is for reply quality only.
