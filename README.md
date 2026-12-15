# ✨ Dream Theaters – WhatsApp Cloud API Bot

Node.js + Express chatbot for Dream Theaters. Customers message your WhatsApp number and can:

- see **Packages**, **Theatre time slots**, **Add-ons**, **Custom decoration** (tap a menu or type keywords like `price`, `slots`, `rose`)
- go through a **guided booking** (name → occasion → date → theatre → slot → package → guests → add-ons → confirm)
- get a booking reference; every booking is saved to `data-store/bookings.jsonl` and (optionally) sent to the owner's WhatsApp

```
src/
  index.js            starts the server
  app.js              Express app (/, /health, /webhook)
  config.js           env vars
  routes/webhook.js   GET verify-token handshake + POST message handler
  services/bot.js     intent routing + booking conversation
  services/whatsapp.js  send text / buttons / lists via Graph API
  services/bookings.js  saves bookings
  data/content.js     ALL prices, packages, slots, add-ons (edit here)
  utils/signature.js  X-Hub-Signature-256 check
test/app.test.js      npm test
```

## 1. Run locally

```bash
npm install
cp .env.example .env      # fill in the values
npm start                 # http://localhost:3000
npm test                  # unit tests
node scripts/check-secrets.js  # fails if a token is committed
```

Expose it to Meta while developing: `npx ngrok http 3000` and use the https URL.

## 2. Meta setup

1. developers.facebook.com → your app → **WhatsApp → API Setup**: copy the **Phone number ID** → `PHONE_NUMBER_ID`.
2. Create a permanent token: Business Settings → **System users** → add user → assign your app + WhatsApp account → generate token with `whatsapp_business_messaging` and `whatsapp_business_management` → `WHATSAPP_TOKEN`.
3. App Settings → Basic → **App secret** → `APP_SECRET`.
4. Choose any `VERIFY_TOKEN` string and copy the App secret from **App Settings → Basic** into `APP_SECRET`. Webhook signatures are enforced: requests without a valid `X-Hub-Signature-256` get 401.
5. Set `GRAPH_VERSION` to a version Meta still supports (for example `v25.0`).

## 3. Deploy

**Render (free):** push this folder to GitHub → New → Web Service (or Blueprint, it reads `render.yaml`) → set the env vars → deploy.

Required env vars: `VERIFY_TOKEN`, `WHATSAPP_TOKEN`, `PHONE_NUMBER_ID`, `APP_SECRET`.
Optional: `GRAPH_VERSION`, `OWNER_PHONE`, `DATA_DIR`, `BOOKING_WEBHOOK_URL`.

In production (`NODE_ENV=production` or `RENDER=true`) the app refuses to start if any required var is missing. Set `STRICT_CONFIG=false` only as a temporary override.

Free instances sleep when idle; use a paid plan for a live business number.

**Railway / any VPS / Docker:** `docker build -t dt-bot . && docker run -p 3000:3000 --env-file .env dt-bot`

Bookings are appended to `DATA_DIR/bookings.jsonl` and sessions to `DATA_DIR/sessions.json`. On Render's free tier the disk is wiped on redeploy, so set `BOOKING_WEBHOOK_URL` to mirror every booking to an external store (Make/n8n/Sheets/database webhook). The exporter retries three times and keeps the local copy as a fallback.

`GET /health` reports uptime, app version, config flags and simple counters (`messagesIn`, `deliveryFailures`, `apiFailures`, `bookings`) without exposing secrets. Logs mask customer phone numbers.

## 4. Connect the webhook (the screen in your screenshot)

- **Callback URL:** `https://YOUR-APP.onrender.com/webhook`
- **Verify token:** same value as `VERIFY_TOKEN`
- Click **Verify and save**, then subscribe to the **messages** field.
- Set the app to **Live** mode, otherwise real customer messages are not delivered.

## Test the hello_world template

Fill `WHATSAPP_TOKEN` and `PHONE_NUMBER_ID` in `.env`, then run:

```powershell
npm run send-template
```

The test is sent to `OWNER_PHONE`. `hello_world` must be approved and available on the WhatsApp number.

## Customising

- Prices, slots, add-ons, wording: `src/data/content.js`
- Booking questions: `src/services/bot.js` (`continueBooking`)

## Limits to know about

- The bot does **not** check real slot availability; the owner confirms each request.
- Booking sessions are in memory (30-minute timeout, reset on restart).
- Free-form messages only reach a customer within 24 hours of their last message to you; to message first you need approved templates.
