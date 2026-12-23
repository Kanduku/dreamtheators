const config = require('../config');
const metrics = require('./metrics');
const db = require('./db');
const mongo = require('./mongo');
const ai = require('./ai');
const { randomUUID } = require('crypto');
const { logger } = require('../utils/logger');
const { whatsappLimiter } = require('../utils/limit');
const observability = require('./observability.service');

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

function failureReason(result) {
  const failedResult = result?.results?.find((item) => !item.ok);
  const error = failedResult?.data?.error || result?.data?.error;
  const message = error?.message
    || failedResult?.error
    || result?.error
    || failedResult?.status
    || result?.status
    || 'send_failed';
  return `${error?.code ? `WhatsApp error ${error.code}: ` : ''}${message}`.slice(0, 200);
}

async function callApiRequest(payload, options = {}) {
  const { retryNetwork = false, kind = 'send', tracking } = options;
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
        ...(tracking?.scheduledMessageId && { scheduled_message_id: tracking.scheduledMessageId }),
        ...(tracking?.scheduledRecipientId && { scheduled_recipient_id: tracking.scheduledRecipientId }),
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

async function text(to, body, tracking) {
  const safeBody = ai.sanitizeOutgoingText(body);
  const results = [];
  for (const part of chunk(safeBody)) {
    results.push(await callApi({ to, type: 'text', text: { body: part, preview_url: false } }, { retryNetwork: false, kind: 'text', tracking }));
  }
  return { ok: results.every((result) => result.ok), results, waMessageIds: results.map((r) => r.waMessageId).filter(Boolean) };
}

async function sendFollowUp(to, body) {
  return text(to, body || "Just checking in. Please let me know if you still need help.");
}

async function template(to, name = config.templateName, languageCode = config.templateLang, components, tracking) {
  const payload = {
    to,
    type: 'template',
    template: { name, language: { code: languageCode || config.templateLang } },
  };
  if (Array.isArray(components) && components.length) payload.template.components = components;
  return callApi(payload, { retryNetwork: false, kind: 'template', tracking });
}

async function media(to, { type = 'image', link, caption = '', filename, tracking } = {}) {
  const safeType = ['image', 'document', 'video', 'audio'].includes(type) ? type : 'image';
  if (!link || typeof link !== 'string') return { ok: false, error: 'media_link_required' };
  const mediaPayload = { link: String(link).trim() };
  if (caption && safeType !== 'audio') mediaPayload.caption = ai.sanitizeOutgoingText(caption).slice(0, 1000);
  if (filename && safeType === 'document') mediaPayload.filename = String(filename).slice(0, 255);
  return callApi({ to, type: safeType, [safeType]: mediaPayload }, { retryNetwork: false, kind: safeType, tracking });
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
  const safeBody = ai.sanitizeOutgoingText(body);
  const safeEntries = entries.map((entry) => ({
    ...entry,
    title: ai.sanitizeOutgoingText(entry.title).slice(0, 20),
  }));
  return callApi({
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: safeBody },
      action: { buttons: safeEntries.map((entry) => ({ type: 'reply', reply: { id: entry.id, title: entry.title } })) },
    },
  }, { retryNetwork: false, kind: 'buttons' });
}

/** List message, up to 10 rows. Row title max 24 chars. */
async function list(to, { header, body, footer, button, title, rows }) {
  const safeHeader = header ? ai.sanitizeOutgoingText(header) : null;
  const safeBody = ai.sanitizeOutgoingText(body);
  const safeFooter = footer ? ai.sanitizeOutgoingText(footer) : null;
  const safeButton = ai.sanitizeOutgoingText(button);
  const safeTitle = ai.sanitizeOutgoingText(title || 'Options');
  const safeRows = rows.map((row) => ({
    id: row.id,
    title: ai.sanitizeOutgoingText(row.title).slice(0, 24),
    ...(row.description && { description: ai.sanitizeOutgoingText(row.description).slice(0, 72) }),
  }));
  return callApi({
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      ...(safeHeader && { header: { type: 'text', text: safeHeader } }),
      body: { text: safeBody },
      ...(safeFooter && { footer: { text: safeFooter } }),
      action: {
        button: safeButton.slice(0, 20),
        sections: [{
          title: safeTitle.slice(0, 24),
          rows: safeRows,
        }],
      },
    },
  }, { retryNetwork: false, kind: 'list' });
}

module.exports = { text, template, media, buttons, list, markRead, callApi, downloadMedia, sendFollowUp, failureReason };
