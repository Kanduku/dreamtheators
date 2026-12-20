// Single source of truth for your personal bot's content.
// WhatsApp formatting: *bold*  _italic_  (markdown headers/tables are not supported).
// Profile/content is loaded from bot.config.json (preferred). Env vars can override for compatibility.
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const LINE = '━━━━━━━━━━━━━━━━━━';
const env = (name, fallback) => {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
};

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
const pick = (envName, cfgValue, fallback) => env(envName, cfgValue ?? fallback);

const ownerName = pick('OWNER_NAME', CFG.ownerName, 'Your Name');
const envSocials = [
  { label: 'GitHub', value: env('OWNER_GITHUB', '') },
  { label: 'LinkedIn', value: env('OWNER_LINKEDIN', '') },
  { label: 'Instagram', value: env('OWNER_INSTAGRAM', '') },
].filter((s) => s.value);
const cfgSocials = Array.isArray(CFG.socials) ? CFG.socials.filter((s) => s && s.label && s.value) : [];

const parseProject = (value, fallback) => {
  if (!value) return fallback;
  const [name, desc, link] = String(value).split('|').map((p) => p.trim());
  return name ? { name, desc: desc || '', link: link || '' } : fallback;
};

const envProjects = [1, 2, 3]
  .map((i) => parseProject(env(`OWNER_PROJECT_${i}`, ''), null))
  .filter(Boolean);
const cfgProjects = Array.isArray(CFG.projects)
  ? CFG.projects.map((p) => (p && p.name ? { name: String(p.name), desc: String(p.desc || ''), link: String(p.link || '') } : null)).filter(Boolean)
  : [];

const PROFILE = {
  botName: pick('BOT_NAME', CFG.botName, 'My Personal Assistant'),
  ownerName,
  tagline: pick('BOT_TAGLINE', CFG.tagline, 'Professional personal assistant'),
  intro: pick('BOT_INTRO', CFG.intro, "Hello. I can help you with information and take a message for the owner."),
  about: pick(
    'OWNER_ABOUT',
    CFG.ownerAbout,
    `Hi, I'm ${ownerName}. I build things, learn fast, and love working on interesting ideas. Use this bot to know more or to reach me directly.`,
  ),
  role: pick('OWNER_ROLE', CFG.ownerRole, 'Developer / Creator'),
  location: pick('OWNER_CITY', CFG.ownerCity, 'India'),
  availability: pick('OWNER_AVAILABILITY', CFG.availability, 'Usually replies within a few hours.'),
  contact: {
    email: pick('OWNER_EMAIL', CFG.contact?.email, 'your@email.com'),
    phone: pick('OWNER_CONTACT_PHONE', CFG.contact?.phone, '+91 XXXXXXXXXX'),
    website: pick('OWNER_WEBSITE', CFG.contact?.website, 'https://your-website.com'),
  },
  socials: envSocials.length ? envSocials : (cfgSocials.length ? cfgSocials : [
    { label: 'GitHub', value: 'https://github.com/yourname' },
    { label: 'LinkedIn', value: 'https://linkedin.com/in/yourname' },
    { label: 'Instagram', value: 'https://instagram.com/yourname' },
  ]),
  projects: envProjects.length ? envProjects : (cfgProjects.length ? cfgProjects : [
    { name: 'Project One', desc: 'Short description of what it does.', link: 'https://example.com' },
    { name: 'Project Two', desc: 'Short description of what it does.', link: 'https://example.com' },
  ]),
};

const fmtList = (items) => items.map((item) => `• ${item}`).join('\n');

const text = {
  welcome: `✨ *${PROFILE.botName.toUpperCase()}* ✨
_${PROFILE.tagline}_

${PROFILE.intro}

Please choose an option below 👇`,

  about: () => `👤 *ABOUT*\n${LINE}\n*${PROFILE.ownerName}*\n${PROFILE.role}\n📍 ${PROFILE.location}\n\n${PROFILE.about}\n\n🕒 *Availability:* ${PROFILE.availability}`,

  projects: () => {
    const lines = PROFILE.projects.map((p, i) => `*${i + 1}. ${p.name}*\n${p.desc}\n🔗 ${p.link}`);
    return `🚀 *PROJECTS / WORK*\n${LINE}\n${lines.join('\n\n')}\n${LINE}\nWant to collaborate? Type *message* to leave a note.`;
  },

  contact: () => {
    const socials = PROFILE.socials.map((s) => `• ${s.label}: ${s.value}`).join('\n');
    return `📇 *CONTACT*\n${LINE}\n📧 Email: ${PROFILE.contact.email}\n📞 Phone: ${PROFILE.contact.phone}\n🌐 Website: ${PROFILE.contact.website}\n\n*Socials*\n${socials}\n${LINE}\nType *message* if you'd like to leave a direct message.`;
  },

  help: () => `🤖 *HOW I CAN HELP*\n${LINE}\n${fmtList([
    '*about* - know about the owner',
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
