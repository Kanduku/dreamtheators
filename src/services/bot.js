const { randomBytes } = require('crypto');
const wa = require('./whatsapp');
const { saveBooking } = require('./bookings');
const sessions = require('./sessions');
const config = require('../config');
const C = require('../data/content');
const { parseBookingDate, isSlotPast } = require('../utils/date');
const { maskPhone } = require('../utils/format');

const getSession = (phone) => sessions.get(phone);

function parseInput(msg) {
  if (msg.type === 'text') return { id: null, text: (msg.text?.body || '').trim() };
  if (msg.type === 'interactive') {
    const r = msg.interactive?.list_reply || msg.interactive?.button_reply || {};
    return { id: r.id || null, text: r.title || '' };
  }
  if (msg.type === 'button') return { id: msg.button?.payload || null, text: msg.button?.text || '' };
  return { id: null, text: '', unsupported: true };
}

const MENU_IDS = ['packages', 'slots', 'addons', 'custom', 'book'];

function keywordIntent(t) {
  if (/^(hi+|hello+|hey+|hai|start|menu|help|namaste|hola)\b/.test(t)) return 'menu';
  if (/package|price|cost|rate|swecha|anandha|ahladha|^1$/.test(t)) return 'packages';
  if (/slot|timing|time|theatre|theater|available|^2$/.test(t)) return 'slots';
  if (/add.?on|rose|led|fog|candle|^3$/.test(t)) return 'addons';
  if (/custom|decoration|theme|^4$/.test(t)) return 'custom';
  if (/book|reserve|confirm|^5$/.test(t)) return 'book';
  return null;
}

const sendMenu = (to) => wa.list(to, {
  header: '✨ DREAM THEATERS ✨', body: C.text.welcome, footer: 'Where Celebrations Come to Life!',
  button: 'View Options', title: 'What would you like?', rows: C.menuRows,
});

// ---------------- main entry ----------------
async function handleMessage(msg) {
  const to = msg.from;
  const input = parseInput(msg);
  const t = input.text.toLowerCase();
  console.log(`[bot] ${maskPhone(to)} (${msg.type}): ${input.id || input.text || '-'}`);
  wa.markRead(msg.id);

  if (input.unsupported) return wa.text(to, 'I can only read text messages for now 🙏\n\n' + C.text.fallback);

  if (/^(cancel|stop|exit|reset)$/.test(t) || input.id === 'cancel') {
    if (await sessions.remove(to)) await wa.text(to, '❌ Booking cancelled. No problem!');
    return sendMenu(to);
  }

  let intent = MENU_IDS.includes(input.id) ? input.id : null;
  const session = await getSession(to);
  // Inside a booking, free text answers the current question; only "menu" or a menu tap breaks out.
  if (!intent && (!session || t === 'menu')) intent = keywordIntent(t);
  if (intent && session) await sessions.remove(to);

  if (!intent && session) return continueBooking(to, session, input);

  switch (intent) {
    case 'menu': return sendMenu(to);
    case 'packages': return wa.text(to, C.text.packages());
    case 'slots': return wa.text(to, C.text.slots());
    case 'addons': return wa.text(to, C.text.addons());
    case 'custom': return wa.text(to, C.text.custom);
    case 'book': return startBooking(to);
    default: return wa.text(to, C.text.fallback);
  }
}

// ---------------- guided booking ----------------
async function startBooking(to) {
  await sessions.set(to, { step: 'name', data: {}, ts: Date.now() });
  await wa.text(to, '📲 *Let\'s book your celebration!* 🎉\n_(Type *cancel* anytime to stop.)_\n\nFirst, what\'s your *name*?');
}

const askOccasion = (to) => wa.list(to, {
  body: 'What are we celebrating? 🎉', button: 'Choose Occasion', title: 'Occasion',
  rows: [
    { id: 'occ_birthday', title: '🎂 Birthday' }, { id: 'occ_anniversary', title: '💍 Anniversary' },
    { id: 'occ_romantic', title: '❤️ Romantic Surprise' }, { id: 'occ_other', title: '🎉 Special Occasion' },
  ],
});
const askTheatre = (to) => wa.buttons(to, '🎬 Which *theatre* would you like?',
  C.theatres.map((t) => ({ id: t.id, title: t.name.replace('THEATRE', 'Theatre') })));
const askSlot = (to, theatre) => wa.list(to, {
  body: `⏰ Pick a time slot for *${theatre.name}*`, button: 'Choose Slot', title: 'Time slots',
  rows: theatre.slots.map((s, i) => ({ id: `slot_${theatre.id}_${i}`, title: s })),
});
const askPackage = (to) => wa.buttons(to,
  '👑 Choose your *package*:\n' + C.packages.map((p) => `• ${p.name} – ${C.fmt(p.price)} (up to ${p.max} guests)`).join('\n'),
  C.packages.map((p) => ({ id: p.id, title: `${p.name[0]}${p.name.slice(1).toLowerCase()} ${C.fmt(p.price)}` })));
const askAddons = (to) => wa.buttons(to,
  '🌹 Any *add-ons*? Type them (e.g. _Fog Effect, HBD LED Letters_) or tap a button.',
  [{ id: 'none', title: 'No add-ons' }, { id: 'view_addons', title: 'See add-ons list' }]);

async function continueBooking(to, s, input) {
  const text = input.text;
  const d = s.data;

  switch (s.step) {
    case 'name':
      if (text.length < 2) return wa.text(to, 'Please type your name 🙂');
      d.name = text; s.step = 'occasion';
      await sessions.set(to, s);
      return askOccasion(to);

    case 'occasion':
      if (!text) return askOccasion(to);
      d.occasion = text.replace(/^[^\p{L}\p{N}]+/u, '') || text; s.step = 'date';
      await sessions.set(to, s);
      return wa.text(to, '📅 Which *date*? (e.g. _25 Dec 2026_)');

    case 'date': {
      const parsed = parseBookingDate(text);
      if (!parsed) return wa.text(to, '📅 Please send a real future date, e.g. _25 Dec 2026_');
      d.date = parsed.display;
      d.dateISO = parsed.iso;
      s.step = 'theatre';
      await sessions.set(to, s);
      return askTheatre(to);
    }

    case 'theatre': {
      const th = C.theatres.find((x) => x.id === input.id) ||
        C.theatres.find((x) => text.match(/[123]/)?.[0] === x.id[1]);
      if (!th) return askTheatre(to);
      d.theatre = th; s.step = 'slot';
      await sessions.set(to, s);
      return askSlot(to, th);
    }

    case 'slot': {
      const m = /^slot_(t\d)_(\d+)$/.exec(input.id || '');
      const slot = m && m[1] === d.theatre.id ? d.theatre.slots[Number(m[2])]
        : d.theatre.slots.find((x) => x.toLowerCase() === text.toLowerCase());
      if (!slot) return askSlot(to, d.theatre);
      if (isSlotPast(d.dateISO, slot)) {
        await wa.text(to, '⏰ That slot has already passed. Please pick another:');
        return askSlot(to, d.theatre);
      }
      d.slot = slot; s.step = 'package';
      await sessions.set(to, s);
      return askPackage(to);
    }

    case 'package': {
      const pkg = C.packages.find((p) => p.id === input.id || text.toLowerCase().includes(p.id)) ||
        C.packages[Number(text) - 1];
      if (!pkg) return askPackage(to);
      d.pkg = pkg; s.step = 'guests';
      await sessions.set(to, s);
      return wa.text(to, `👥 How many *guests* in total? (max ${pkg.max} for ${pkg.name})`);
    }

    case 'guests': {
      const n = parseInt(text, 10);
      if (!Number.isInteger(n) || n < 1) return wa.text(to, 'Please send a number, e.g. *4*');
      if (!C.estimate(d.pkg, n)) return wa.text(to, `${d.pkg.name} allows a maximum of *${d.pkg.max}* guests. Please send a smaller number, or type *menu* to pick a bigger package.`);
      d.guests = n; s.step = 'addons';
      await sessions.set(to, s);
      return askAddons(to);
    }

    case 'addons': {
      if (input.id === 'view_addons') { await wa.text(to, C.text.addons()); return askAddons(to); }
      if (!text) return askAddons(to);
      d.addons = input.id === 'none' || /^(no|none|nope|skip|nothing)$/i.test(text) ? 'None' : text;
      s.step = 'confirm';
      await sessions.set(to, s);
      return wa.buttons(to, summary(d) + '\n\nShall I submit this?',
        [{ id: 'confirm', title: 'Confirm Booking' }, { id: 'cancel', title: 'Cancel' }]);
    }

    case 'confirm':
      if (input.id === 'confirm' || /^(yes|y|confirm|ok|okay)$/i.test(text)) return finalise(to, s);
      return wa.buttons(to, 'Please tap *Confirm Booking* to submit, or *Cancel* to stop.',
        [{ id: 'confirm', title: 'Confirm Booking' }, { id: 'cancel', title: 'Cancel' }]);
    default:
      await sessions.remove(to);
      return wa.text(to, C.text.fallback);
  }
}

function summary(d) {
  const est = C.estimate(d.pkg, d.guests);
  const priced = C.priceAddons(d.addons);
  const addonDetail = priced.items.length
    ? `\n   ${priced.items.map((item) => `${item.name} ${C.fmt(item.price)}`).join(', ')}`
    : '';
  return `📋 *BOOKING SUMMARY*\n${C.LINE}\n` +
    `👤 ${d.name}\n🎉 ${d.occasion}\n📅 ${d.date}\n🎬 ${d.theatre.name} · ${d.slot}\n` +
    `👑 ${d.pkg.name} PACKAGE\n👥 ${d.guests} guests` +
    (est.extra ? ` (${est.extra} extra × ${C.fmt(C.EXTRA_GUEST_PRICE)})` : '') +
    `\n🌹 Add-ons: ${d.addons}${addonDetail}\n` +
    `💰 Package: *${C.fmt(est.total)}* · Add-ons: *${C.fmt(priced.total)}*\n` +
    `💰 Grand total: *${C.fmt(est.total + priced.total)}*\n${C.LINE}`;
}

async function finalise(to, s) {
  await sessions.remove(to);
  const d = s.data;
  const est = C.estimate(d.pkg, d.guests);
  const priced = C.priceAddons(d.addons);
  const id = `DT-${randomBytes(4).toString('hex').toUpperCase()}`;

  await saveBooking({
    id, phone: to, name: d.name, occasion: d.occasion, date: d.date, dateISO: d.dateISO,
    theatre: d.theatre.name, slot: d.slot, package: d.pkg.name, guests: d.guests,
    addons: d.addons, addonsTotal: priced.total, estimatedTotal: est.total,
    grandTotal: est.total + priced.total, createdAt: new Date().toISOString(),
  });

  await wa.text(to,
    `✅ *Booking request received!*\n🔖 Reference: *${id}*\n\n${summary(d)}\n\n` +
    `Our team will confirm slot availability and payment details shortly. 🎬\n${C.CONTACT}\n\n${C.text.footer}`);

  if (config.ownerPhone && config.ownerPhone !== to) {
    await wa.text(config.ownerPhone, `🔔 *New booking ${id}*\n📱 +${to}\n\n${summary(d)}`);
  }
}

module.exports = { handleMessage, parseInput, keywordIntent };
