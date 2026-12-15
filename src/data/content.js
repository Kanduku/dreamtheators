// Single source of truth for everything Dream Theaters sells.
// WhatsApp formatting: *bold*  _italic_  (markdown headers/tables are not supported).
const LINE = '━━━━━━━━━━━━━━━━━━';
const CONTACT_PHONE = '+91 63050 38884';
const CONTACT = `📞 WhatsApp / Call: *${CONTACT_PHONE}*`;
const EXTRA_GUEST_PRICE = 200;
const fmt = (n) => '₹' + n.toLocaleString('en-IN');

const packages = [
  { id: 'swecha', name: 'SWECHA', price: 1299, included: 4, max: 4,
    detail: null, tagline: 'A perfect start for your special celebrations!' },
  { id: 'anandha', name: 'ANANDHA', price: 2999, included: 6, max: 9,
    detail: 'Includes 6 guests + 3 additional guests (₹200 extra per guest).', tagline: 'More joy, more memories!' },
  { id: 'ahladha', name: 'AHLADHA', price: 4699, included: 8, max: 14,
    detail: 'Includes 8 guests + 6 additional guests (₹200 extra per guest).', tagline: 'The ultimate celebration experience!' },
];

const theatres = [
  { id: 't1', name: 'THEATRE 1', slots: [
    '11:00 AM – 12:30 PM', '1:00 PM – 2:30 PM', '3:00 PM – 4:30 PM', '5:00 PM – 6:30 PM',
    '7:00 PM – 8:30 PM', '9:00 PM – 10:30 PM', '11:00 PM – 12:30 AM'] },
  { id: 't2', name: 'THEATRE 2', slots: [
    '11:00 AM – 1:30 PM', '2:00 PM – 4:30 PM', '5:00 PM – 7:30 PM', '8:00 PM – 10:30 PM', '10:30 PM – 12:30 AM'] },
  { id: 't3', name: 'THEATRE 3', slots: [
    '11:00 AM – 1:30 PM', '2:00 PM – 4:30 PM', '5:00 PM – 7:30 PM', '8:00 PM – 10:30 PM', '10:30 PM – 12:30 AM'] },
];

const addons = [
  ['Single Rose', 45], ['Sash', 59], ['Rose Patch', 599], ['Princess Crown', 99],
  ['Photo Clippings', 599], ['Passage Car Entry – Kids', 499], ['Passage Entry – Bubbles', 299],
  ['Entrance Rose Path', 4999], ['Light Specs', 49], ['HBD LED Letters', 99], ['Fog Effect', 499],
  ['Customize Your Name with LED Letters', 199], ['Cold Fire (4 PCS)', 1500], ['Candle Path', 299],
  ['Candle Light Theme in Theatre', 599], ['Blind Fold', 99], ['1.5 Hours – S-1 with Editing', 1999],
];

/** Match free-text add-ons against the catalogue and total the known items. */
function priceAddons(value) {
  const text = String(value || '').toLowerCase();
  if (!text || /^(no|none|nope|skip|nothing)$/i.test(text.trim())) return { items: [], total: 0 };

  const items = [];
  for (const [name, price] of addons) {
    const needle = name.toLowerCase();
    const shortNeedle = needle.split(' ').slice(0, 3).join(' ');
    if (text.includes(needle) || (shortNeedle !== needle && text.includes(shortNeedle))) {
      items.push({ name, price });
    }
  }
  return { items, total: items.reduce((sum, item) => sum + item.price, 0) };
}

const CUSTOM_DECOR_FROM = 9999;

/** Package price + ₹200 for each guest above the included count. Returns null if over the max. */
function estimate(pkg, guests) {
  if (guests < 1 || guests > pkg.max) return null;
  const extra = Math.max(0, guests - pkg.included);
  return { extra, total: pkg.price + extra * EXTRA_GUEST_PRICE };
}

const text = {
  welcome: `✨ *DREAM THEATERS* ✨
_Celebrate Life's Special Moments in a Bigger Way!_ 🎬

Make your birthdays, anniversaries, surprises and special occasions unforgettable with a private theatre celebration!

🎂 Birthdays  💍 Anniversaries  ❤️ Surprises  🎉 Special Occasions

Please choose an option below 👇`,

  packages: () => `👑 *OUR CELEBRATION PACKAGES*\n${LINE}\n` +
    packages.map((p, i) =>
      `🖤 *${i + 1}. ${p.name} PACKAGE*\n💰 *${fmt(p.price)}*\n👥 Maximum ${p.max} Guests\n` +
      (p.detail ? p.detail + '\n' : '') + p.tagline).join('\n\n') +
    `\n${LINE}\nType *slots*, *addons* or *book* to continue.`,

  slots: () => `🎬 *THEATRE TIME SLOTS*\n${LINE}\n` +
    theatres.map((t) => `*${t.name}*\n` + t.slots.map((s) => `• ${s}`).join('\n')).join('\n\n') +
    `\n${LINE}\nType *book* to reserve your slot.`,

  addons: () => `🌹 *CELEBRATION ADD-ONS*\n_Make your celebration extra special!_\n${LINE}\n` +
    addons.map(([n, p]) => `• ${n} – ${fmt(p)}`).join('\n') +
    `\n${LINE}\n✨ *CUSTOMIZED DECORATION* starting from *${fmt(CUSTOM_DECOR_FROM)}*`,

  custom: `✨ *CUSTOMIZED DECORATION*\nStarting from *${fmt(CUSTOM_DECOR_FROM)}*\n\nTell us your theme and we'll make it happen! 👑\n${CONTACT}`,

  fallback: `Sorry, I didn't catch that 🙏\nType *menu* to see our options, or call us: *${CONTACT_PHONE}*`,

  footer: `✨ *DREAM THEATERS*\n_Where Celebrations Come to Life!_`,
};

const menuRows = [
  { id: 'packages', title: '👑 Packages', description: 'Swecha, Anandha, Ahladha' },
  { id: 'slots', title: '🎬 Theatre Time Slots', description: 'Theatre 1, 2 & 3' },
  { id: 'addons', title: '🌹 Celebration Add-ons', description: 'Roses, LEDs, fog & more' },
  { id: 'custom', title: '✨ Custom Decoration', description: `Starting from ${fmt(CUSTOM_DECOR_FROM)}` },
  { id: 'book', title: '📲 Book Now', description: 'Reserve your celebration' },
];

module.exports = {
  LINE, CONTACT, CONTACT_PHONE, EXTRA_GUEST_PRICE, fmt,
  packages, theatres, addons, text, menuRows, estimate, priceAddons,
};
