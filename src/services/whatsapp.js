const config = require('../config');
const metrics = require('./metrics');
const db = require('./db');
const mongo = require('./mongo');
const ai = require('./ai');
const { randomUUID } = require('crypto');
const { logger } = require('../utils/logger');
const { whatsappLimiter } = require('../utils/limit');

const MAX_ATTEMPTS = 3;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

const url = () => `https://graph.facebook.com/${config.graphVersion}/${config.phoneNumberId}/messages`;
const mediaUrl = (id) => `https://graph.facebook.com/${config.graphVersion}/${id}`;
const MAX_MEDIA_BYTES = 12 * 1024 * 1024;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shouldRetryNetworkError(err) {
  // Timeouts/network errors are ambiguous for non-idempotent sends: the server may
  // have accepted the message before the response was lost. Do not auto-retry.
  const msg = String(err?.message || '').toLowerCase();
  if (msg.includes('timeout') || msg.includes('aborted') || msg.includes('fetch failed') || msg.includes('network')) return false;
  return false;
}

async function callApiRequest(payload, options = {}) {
  const { retryNetwork = false, kind = 'send' } = options;
  const outboundId = randomUUID();
  if (!config.phoneNumberId || !config.whatsappToken) {
    metrics.inc('apiFailures');
    console.error('[whatsapp] WHATSAPP_TOKEN or PHONE_NUMBER_ID is not configured');
    return { ok: false, error: 'not_configured' };
  }

  try {
    if (mongo.isEnabled()) {
      await (await mongo.collection('outbound_messages')).insertOne({
        _id: outboundId,
        recipient: String(payload.to || ''),
        kind,
        payload_type: payload.type || 'status',
        status: 'sending',
        created_at: new Date(),
        updated_at: new Date(),
      });
    } else {
      db.logOutbound({ id: outboundId, to: payload.to, kind, status: 'sending', payloadType: payload.type });
    }
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'whatsapp.outbound_log_create_failed');
    throw err;
  }

  const updateOutbound = async (patch) => {
    try {
      if (mongo.isEnabled()) {
        await (await mongo.collection('outbound_messages')).updateOne(
          { _id: outboundId },
          { $set: { ...patch, updated_at: new Date() } },
        );
      } else if (patch.status) {
        db.logOutbound({ id: outboundId, to: payload.to, kind, status: patch.status, waMessageId: patch.wa_message_id });
      }
    } catch (err) {
      logger.error({ outboundId, err: err.name, code: err.code }, 'whatsapp.outbound_log_update_failed');
    }
  };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url(), {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.whatsappToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        const detail = data.error?.code ? ` (code ${data.error.code}: ${data.error.message})` : '';
        if (RETRYABLE_STATUS.has(response.status) && attempt < MAX_ATTEMPTS) {
          console.warn(`[whatsapp] ${response.status}${detail} - retry ${attempt}/${MAX_ATTEMPTS - 1}`);
          await sleep(300 * 2 ** (attempt - 1));
          continue;
        }
        metrics.inc('apiFailures');
        console.error('[whatsapp] API error', response.status, data.error?.code || 'unknown');
        await updateOutbound({ status: 'failed', http_status: response.status, error_code: data.error?.code || null });
        return { ok: false, status: response.status, data };
      }

      const waMessageId = data?.messages?.[0]?.id || null;
      await updateOutbound({
        status: 'accepted',
        ...(waMessageId && { wa_message_id: waMessageId }),
        accepted_at: new Date(),
      });
      return { ok: true, data, waMessageId };
    } catch (err) {
      const canRetry = retryNetwork && shouldRetryNetworkError(err) && attempt < MAX_ATTEMPTS;
      if (canRetry) {
        console.warn(`[whatsapp] request failed: ${err.message} - retry ${attempt}/${MAX_ATTEMPTS - 1}`);
        await sleep(300 * 2 ** (attempt - 1));
        continue;
      }
      metrics.inc('apiFailures');
      console.error('[whatsapp] request failed:', err.message);
      await updateOutbound({ status: 'unknown', error_code: err.name || 'request_failed' });
      return { ok: false, error: err.message, ambiguous: !retryNetwork };
    }
  }
  metrics.inc('apiFailures');
  return { ok: false, error: 'exhausted' };
}

function callApi(payload, options = {}) {
  return whatsappLimiter(() => callApiRequest(payload, options));
}

// WhatsApp text limit is 4096 chars; split on line breaks if needed.
function chunk(body, max = 3800) {
  if (body.length <= max) return [body];
  const parts = [];
  let current = '';
  for (const line of body.split('\n')) {
    if ((current + '\n' + line).length > max) {
      parts.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) parts.push(current);
  return parts;
}

async function text(to, body) {
  const englishBody = await ai.ensureEnglishText(body);
  const results = [];
  for (const part of chunk(englishBody)) {
    results.push(await callApi({ to, type: 'text', text: { body: part, preview_url: false } }, { retryNetwork: false, kind: 'text' }));
  }
  return { ok: results.every((result) => result.ok), results, waMessageIds: results.map((r) => r.waMessageId).filter(Boolean) };
}

async function sendFollowUp(to, body) {
  return text(to, body || "Just checking in. Please let me know if you still need help.");
}

async function template(to, name = config.templateName) {
  return callApi({
    to,
    type: 'template',
    template: { name, language: { code: config.templateLang } },
  }, { retryNetwork: false, kind: 'template' });
}

const markRead = (messageId) => callApi({ status: 'read', message_id: messageId }, { retryNetwork: false, kind: 'read' });

/** Download a WhatsApp media object. Returns a Buffer + mime type. */
async function downloadMedia(mediaId) {
  if (!config.phoneNumberId || !config.whatsappToken || !mediaId) {
    return { ok: false, error: 'not_configured' };
  }
  try {
    const metaRes = await fetch(`${mediaUrl(mediaId)}?fields=url`, {
      headers: { Authorization: `Bearer ${config.whatsappToken}` },
      signal: AbortSignal.timeout(15000),
    });
    const meta = await metaRes.json().catch(() => ({}));
    if (!metaRes.ok || !meta.url) {
      console.error('[whatsapp] media url failed', metaRes.status, JSON.stringify(meta));
      return { ok: false, status: metaRes.status, data: meta };
    }

    const fileRes = await fetch(meta.url, {
      headers: { Authorization: `Bearer ${config.whatsappToken}` },
      signal: AbortSignal.timeout(20000),
    });
    if (!fileRes.ok) return { ok: false, status: fileRes.status };

    const declared = Number(fileRes.headers.get('content-length') || 0);
    if (declared > MAX_MEDIA_BYTES) return { ok: false, error: 'too_large' };

    const buffer = Buffer.from(await fileRes.arrayBuffer());
    if (buffer.length > MAX_MEDIA_BYTES) return { ok: false, error: 'too_large' };

    return {
      ok: true,
      buffer,
      mimeType: fileRes.headers.get('content-type') || 'audio/ogg',
    };
  } catch (err) {
    console.error('[whatsapp] media download failed:', err.message);
    return { ok: false, error: err.message };
  }
}

/** Up to 3 quick-reply buttons. Titles max 20 chars. */
async function buttons(to, body, entries) {
  const englishBody = await ai.ensureEnglishText(body);
  const englishEntries = await Promise.all(entries.map(async (entry) => ({
    ...entry,
    title: (await ai.ensureEnglishText(entry.title, 'Option')).slice(0, 20),
  })));
  return callApi({
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: englishBody },
      action: { buttons: englishEntries.map((entry) => ({ type: 'reply', reply: { id: entry.id, title: entry.title } })) },
    },
  }, { retryNetwork: false, kind: 'buttons' });
}

/** List message, up to 10 rows. Row title max 24 chars. */
async function list(to, { header, body, footer, button, title, rows }) {
  const [englishHeader, englishBody, englishFooter, englishButton, englishTitle] = await Promise.all([
    header ? ai.ensureEnglishText(header, 'Information') : null,
    ai.ensureEnglishText(body),
    footer ? ai.ensureEnglishText(footer, 'How can I help?') : null,
    ai.ensureEnglishText(button, 'Options'),
    ai.ensureEnglishText(title || 'Options', 'Options'),
  ]);
  const englishRows = await Promise.all(rows.map(async (row) => ({
    id: row.id,
    title: (await ai.ensureEnglishText(row.title, 'Option')).slice(0, 24),
    ...(row.description && { description: (await ai.ensureEnglishText(row.description, 'Details available on request.')).slice(0, 72) }),
  })));
  return callApi({
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      ...(englishHeader && { header: { type: 'text', text: englishHeader } }),
      body: { text: englishBody },
      ...(englishFooter && { footer: { text: englishFooter } }),
      action: {
        button: englishButton.slice(0, 20),
        sections: [{
          title: englishTitle.slice(0, 24),
          rows: englishRows,
        }],
      },
    },
  }, { retryNetwork: false, kind: 'list' });
}

module.exports = { text, template, buttons, list, markRead, callApi, downloadMedia, sendFollowUp };
