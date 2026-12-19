# 🤖 Personal WhatsApp Assistant Bot

Node.js + Express WhatsApp Cloud API chatbot for a personal WhatsApp number. When someone messages you, the bot can:

- introduce you (**About**)
- share your **Projects / work** and links
- share your **Contact** details and socials
- collect a **"Leave a message"** note (name + message) and notify you on WhatsApp

Everything the bot says is driven by one file: `src/data/content.js`.

```
src/
  index.js            starts the server
  app.js              Express app (/, /health, /webhook)
  config.js           env vars
  routes/webhook.js   GET verify-token handshake + POST message handler
  services/bot.js     intent routing + "leave a message" flow
  services/whatsapp.js  send text / buttons / lists via Graph API
  services/messages.js  saves message submissions
  data/content.js     YOUR profile, links, projects, wording (edit here)
  utils/format.js     helpers (log masking)
test/app.test.js      npm test
```

## 1. Run locally

```bash
npm install
cp .env.example .env      # fill in the values
npm start                 # http://localhost:3000
npm test                  # unit tests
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
Optional: `GRAPH_VERSION`, `OWNER_PHONE`, `DATA_DIR`, `MESSAGE_WEBHOOK_URL`.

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

This is the only file you need to change to personalize the bot.

## How messages are stored

When someone uses **Leave a message**, the bot:

- saves the submission to `DATA_DIR/messages.jsonl` (and to `MESSAGE_WEBHOOK_URL` if set)
- sends you a WhatsApp alert (if `OWNER_PHONE` is set and different from the sender)

On Render's free tier the local disk is wiped on redeploy, so set `MESSAGE_WEBHOOK_URL` to mirror messages to an external store (Make/n8n/Google Sheets/database webhook).

`GET /health` reports uptime, version, config flags and counters (`messagesIn`, `messages`, `deliveryFailures`, `apiFailures`) without exposing secrets. Logs mask phone numbers.

## Test the hello_world template

Fill `WHATSAPP_TOKEN` and `PHONE_NUMBER_ID` in `.env`, then run:

```bash
npm run send-template
```

## Limits to know about

- The bot can only send free-form replies within 24 hours of the user's last message; to message first you need approved templates.
- Conversation state is in memory / a small local file (30-minute timeout).
