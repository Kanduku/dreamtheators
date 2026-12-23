// Single source of truth for your personal bot's content.
// WhatsApp formatting: *bold*  _italic_  (markdown headers/tables are not supported).
// Profile/content is loaded from bot.config.json; environment variables are not used here.
const fs = require('fs');
const path = require('path');

const LINE = '━━━━━━━━━━━━━━━━━━';
const isPlaceholder = (value) => !value || /your name|your@email|your-website|yourname|example\.com|x{3,}|project one|project two|short description|usually replies within a few hours/i.test(String(value));
const displayValue = (value) => isPlaceholder(value) ? '' : String(value).trim();

function loadJsonConfig() {
  const configPath = path.resolve(__dirname, '../../bot.config.json');
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const CFG = loadJsonConfig();
const pick = (cfgValue, fallback) => cfgValue ?? fallback;
const vocabulary = (value) => Array.isArray(value)
  ? value.map((item) => typeof item === 'string' ? item : item?.name).filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
  : [];

const ownerName = pick(CFG.ownerName, 'Nagendra Kumar');
const cfgSocials = Array.isArray(CFG.socials) ? CFG.socials.filter((s) => s && s.label && s.value) : [];
const cfgProjects = Array.isArray(CFG.projects)
  ? CFG.projects
    .map((p) => (p && p.name ? { name: String(p.name), desc: String(p.desc || ''), link: String(p.link || '') } : null))
    .filter((p) => p && !/(project one|project two|short description|example\.com)/i.test(`${p.name} ${p.desc} ${p.link}`))
  : [];

const PROFILE = {
  botName: pick(CFG.botName, 'My Personal Assistant'),
  ownerName,
  tagline: pick(CFG.tagline, 'Professional personal assistant'),
  intro: pick(CFG.intro, 'Hello. I can help you with information and take a message for the owner.'),
  about: pick(CFG.ownerAbout, `Hi, I'm ${ownerName}. I build things, learn fast, and love working on interesting ideas. Use this bot to know more or to reach me directly.`),
  role: pick(CFG.ownerRole, 'Developer / Creator'),
  location: pick(CFG.ownerCity, 'India'),
  availability: pick(CFG.availability, 'Usually replies within a few hours.'),
  services: vocabulary(CFG.services),
  packages: vocabulary(CFG.packages),
  pricing: pick(CFG.pricing, ''),
  contact: {
    email: pick(CFG.contact?.email, 'nagendrakandukuru96@gmail.com'),
    phone: pick(CFG.contact?.phone, '+91 9391999571'),
    website: pick(CFG.contact?.website, 'https://nagendra-hi4y.onrender.com/'),
  },
  socials: cfgSocials.length ? cfgSocials : [
    { label: 'GitHub', value: 'https://github.com/kanduku' },
    { label: 'LinkedIn', value: 'https://linkedin.com/in/nagendra-kandukuru/' },
    { label: 'Instagram', value: 'https://instagram.com/nagendra_kandukuru' },
  ],
  projects: cfgProjects,
};

const fmtList = (items) => items.map((item) => `• ${item}`).join('\n');

const text = {
  welcome: `✨ *${PROFILE.botName.toUpperCase()}* ✨
_${PROFILE.tagline}_

${PROFILE.intro}

Please choose an option below 👇`,

  about: () => {
    const details = [
      displayValue(PROFILE.ownerName) ? `*${PROFILE.ownerName}*` : '',
      displayValue(PROFILE.role),
      displayValue(PROFILE.location) ? `📍 ${PROFILE.location}` : '',
      displayValue(PROFILE.about),
      displayValue(PROFILE.availability) ? `🕒 *Availability:* ${PROFILE.availability}` : '',
    ].filter(Boolean);
    const body = details.length
      ? details.join('\n')
      : 'I don’t have verified profile details to share yet. I can pass a question to the owner.';
    return `👤 *ABOUT*\n${LINE}\n${body}`;
  },

  projects: () => {
    if (!PROFILE.projects.length) {
      return `🚀 *PROJECTS / WORK*\n${LINE}\nI don’t have verified project details to share yet. I can pass a question about the owner’s work along. Type *message* to leave a note.`;
    }
    const lines = PROFILE.projects.map((p, i) => `*${i + 1}. ${p.name}*\n${p.desc}\n🔗 ${p.link}`);
    return `🚀 *PROJECTS / WORK*\n${LINE}\n${lines.join('\n\n')}\n${LINE}\nWant to collaborate? Type *message* to leave a note.`;
  },

  contact: () => {
    const details = [
      displayValue(PROFILE.contact.email) ? `📧 Email: ${PROFILE.contact.email}` : '',
      displayValue(PROFILE.contact.phone) ? `📞 Phone number: ${PROFILE.contact.phone}` : '',
      displayValue(PROFILE.contact.website) ? `🌐 Website: ${PROFILE.contact.website}` : '',
    ].filter(Boolean);
    const socials = PROFILE.socials.filter((social) => displayValue(social.value)).map((social) => `• ${social.label}: ${social.value}`);
    const body = [...details, ...(socials.length ? ['', '*Socials*', ...socials] : [])];
    if (!body.length) body.push('I don’t have verified contact details to share yet.');
    return `📇 *CONTACT*\n${LINE}\n${body.join('\n')}\n${LINE}\nType *message* if you'd like me to pass a note along.`;
  },

  help: () => `🤖 *HOW I CAN HELP*\n${LINE}\n${fmtList([
    '*about* - know about the owner',
    '*appointment* - request a meeting (the owner confirms the time)',
    '*projects* - see projects/work',
    '*contact* - get contact & social links',
    '*message* - leave a message for the owner',
    '*menu* - show options',
  ])}\n\nYou can also just type your question and I'll do my best to help.`,

  fallback: "I'm sorry, I did not fully understand your message. Could you please rephrase it so I can assist you?",

  footer: `*${PROFILE.botName}*`,
};

const menuRows = [
  { id: 'about', title: '👤 About', description: `About ${PROFILE.ownerName}` },
  { id: 'projects', title: '🚀 Projects', description: 'Work and links' },
  { id: 'contact', title: '📇 Contact', description: 'Email, phone, socials' },
  { id: 'message', title: '✉️ Leave a message', description: 'Send a note to the owner' },
  { id: 'help', title: '❓ Help', description: 'What this bot can do' },
];

function getProfileIssues() {
  const issues = [];
  const name = String(PROFILE.ownerName || '').trim();
  if (!name || /your name/i.test(name)) issues.push('set PROFILE.ownerName');
  const email = String(PROFILE.contact?.email || '');
  if (!email || /your@email\.com/i.test(email) || /example\.com/i.test(email)) issues.push('set PROFILE.contact.email');
  const phone = String(PROFILE.contact?.phone || '');
  if (!phone || /X{3,}/.test(phone)) issues.push('set PROFILE.contact.phone');
  const website = String(PROFILE.contact?.website || '');
  if (!website || /your-website\.com/i.test(website)) issues.push('set PROFILE.contact.website');
  const placeholderSocial = (PROFILE.socials || []).some((s) => /yourname|example\.com/i.test(String(s.value || '')));
  if (placeholderSocial) issues.push('update PROFILE.socials links');
  const placeholderProject = (PROFILE.projects || []).some((p) => /Project One|Project Two|example\.com|Short description/i.test(`${p.name} ${p.desc} ${p.link}`));
  if (placeholderProject) issues.push('update PROFILE.projects');
  if (/Your Name/.test(String(PROFILE.about || ''))) issues.push('personalize PROFILE.about');
  return issues;
}

module.exports = { LINE, PROFILE, text, menuRows, getProfileIssues };
