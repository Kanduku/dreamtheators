const config = require('../config');

const url = () => `https://graph.facebook.com/${config.graphVersion}/${config.phoneNumberId}/messages`;

async function callApi(payload) {
  try {
    const res = await fetch(url(), {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.whatsappToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) console.error('[whatsapp] API error', res.status, JSON.stringify(data));
    return data;
  } catch (err) {
    console.error('[whatsapp] request failed:', err.message);
    return null;
  }
}

// WhatsApp text limit is 4096 chars; split on line breaks if needed.
function chunk(body, max = 3800) {
  if (body.length <= max) return [body];
  const parts = []; let cur = '';
  for (const line of body.split('\n')) {
    if ((cur + '\n' + line).length > max) { parts.push(cur); cur = line; }
    else cur = cur ? cur + '\n' + line : line;
  }
  if (cur) parts.push(cur);
  return parts;
}

async function text(to, body) {
  for (const part of chunk(body)) {
    await callApi({ to, type: 'text', text: { body: part, preview_url: false } });
  }
}

async function template(to, name = 'hello_world', languageCode = 'en_US') {
  return callApi({
    to,
    type: 'template',
    template: { name, language: { code: languageCode } },
  });
}

const markRead = (messageId) => callApi({ status: 'read', message_id: messageId });

/** Up to 3 quick-reply buttons. Titles max 20 chars. */
const buttons = (to, body, list) => callApi({
  to, type: 'interactive',
  interactive: {
    type: 'button',
    body: { text: body },
    action: { buttons: list.map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) },
  },
});

/** List message, up to 10 rows. Row title max 24 chars. */
const list = (to, { header, body, footer, button, title, rows }) => callApi({
  to, type: 'interactive',
  interactive: {
    type: 'list',
    ...(header && { header: { type: 'text', text: header } }),
    body: { text: body },
    ...(footer && { footer: { text: footer } }),
    action: {
      button: button.slice(0, 20),
      sections: [{ title: (title || 'Options').slice(0, 24),
        rows: rows.map((r) => ({ id: r.id, title: r.title.slice(0, 24), ...(r.description && { description: r.description.slice(0, 72) }) })) }],
    },
  },
});

module.exports = { text, template, buttons, list, markRead };
