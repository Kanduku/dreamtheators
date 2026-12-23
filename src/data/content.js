// Single source of truth for your personal bot's content.
// WhatsApp formatting: *bold*  _italic_  (markdown headers/tables are not supported).
// Profile/content is loaded from bot.config.json; environment variables are not used here.
const fs = require('fs');
const path = require('path');

const isPlaceholder = (value) => !value || /your name|your@email|your-website|yourname|example\.com|x{3,}|project one|project two|short description|developer\s*\/\s*creator|professional personal assistant|usually replies within a few hours/i.test(String(value));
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

const ownerName = displayValue(pick(CFG.ownerName, 'Nagendra Kumar')) || 'the owner';
const cfgSocials = Array.isArray(CFG.socials) ? CFG.socials
  .filter((social) => social && displayValue(social.label) && displayValue(social.value))
  .map((social) => ({ label: displayValue(social.label), value: displayValue(social.value) })) : [];
const cfgProjects = Array.isArray(CFG.projects)
  ? CFG.projects
    .map((p) => (p && p.name ? { name: String(p.name), desc: String(p.desc || ''), link: String(p.link || '') } : null))
    .filter((p) => p && !/(project one|project two|short description|example\.com)/i.test(`${p.name} ${p.desc} ${p.link}`))
  : [];

const PROFILE = {
  botName: displayValue(pick(CFG.botName, 'Nagendra | Dream Theatres')) || 'Nagendra',
  ownerName,
  tagline: displayValue(pick(CFG.tagline, "Nagendra's WhatsApp")),
  intro: displayValue(pick(CFG.intro, `Hi! I'm ${ownerName}'s AI assistant. I can help with routine questions or pass a message along.`)),
  about: displayValue(pick(CFG.ownerAbout, '')),
  role: displayValue(pick(CFG.ownerRole, '')),
  location: displayValue(pick(CFG.ownerCity, '')),
  availability: displayValue(pick(CFG.availability, '')),
  services: vocabulary(CFG.services).filter((item) => !isPlaceholder(item)),
  packages: vocabulary(CFG.packages).filter((item) => !isPlaceholder(item)),
  pricing: typeof CFG.pricing === 'string' ? displayValue(CFG.pricing) : (CFG.pricing || ''),
  contact: {
    email: displayValue(pick(CFG.contact?.email, 'nagendrakandukuru96@gmail.com')),
    phone: displayValue(pick(CFG.contact?.phone, '+91 9391999571')),
    website: displayValue(pick(CFG.contact?.website, 'https://nagendra-hi4y.onrender.com/')),
  },
  socials: cfgSocials.length ? cfgSocials : [
    { label: 'GitHub', value: 'https://github.com/kanduku' },
    { label: 'LinkedIn', value: 'https://linkedin.com/in/nagendra-kandukuru/' },
    { label: 'Instagram', value: 'https://instagram.com/nagendra_kandukuru' },
  ],
  projects: cfgProjects,
};

const text = {
  welcome: PROFILE.intro,
  greeting: `Hi! I’m ${PROFILE.ownerName}’s AI assistant. What can I help with?`,
  identity: `I’m the AI assistant on ${PROFILE.ownerName}’s WhatsApp, not a person. I can answer routine questions or pass a message to him.`,

  about: () => {
    const verifiedBio = [
      displayValue(PROFILE.role),
      displayValue(PROFILE.about),
      displayValue(PROFILE.availability),
    ].filter(Boolean);
    const location = displayValue(PROFILE.location);
    if (!verifiedBio.length) {
      const basedIn = location ? `${PROFILE.ownerName} is based in ${location}. ` : '';
      return `${basedIn}I don’t have verified details about his work to share yet. I can pass a question to him.`;
    }
    return [PROFILE.ownerName, ...verifiedBio, location].filter(Boolean).join('\n');
  },

  projects: () => {
    if (!PROFILE.projects.length) {
      return 'I don’t have verified project details to share yet. You can ask about Nagendra’s work or leave him a message.';
    }
    const lines = PROFILE.projects.map((project) => [
      project.name,
      project.desc,
      project.link,
    ].filter(Boolean).join('\n'));
    return `${lines.join('\n\n')}\n\nWant to ask Nagendra about a project? Send him a message.`;
  },

  contact: () => {
    const details = [
      displayValue(PROFILE.contact.email) ? `Email: ${PROFILE.contact.email}` : '',
      displayValue(PROFILE.contact.phone) ? `Phone number: ${PROFILE.contact.phone}` : '',
      displayValue(PROFILE.contact.website) ? `Website: ${PROFILE.contact.website}` : '',
    ].filter(Boolean);
    const socials = PROFILE.socials.filter((social) => displayValue(social.value)).map((social) => `- ${social.label}: ${social.value}`);
    const body = [...details, ...(socials.length ? ['', ...socials] : [])];
    if (!body.length) body.push('I don’t have verified contact details to share yet.');
    return `${body.join('\n')}\n\nSend a message if you’d like me to pass a note to Nagendra.`;
  },

  help: () => 'Ask me about Nagendra’s work or projects, request his contact details, or ask me to pass him a message. I can collect an appointment request, but Nagendra confirms availability.',

  fallback: 'I’m not sure I understood. What would you like to know?',

  footer: `*${PROFILE.botName}*`,
};

const menuRows = [
  { id: 'about', title: 'About Nagendra', description: 'A little about his work' },
  { id: 'projects', title: 'Projects', description: 'Work and project links' },
  { id: 'contact', title: 'Contact', description: 'Ways to reach Nagendra' },
  { id: 'message', title: 'Leave a message', description: 'Pass a note to Nagendra' },
];

function getProfileIssues() {
  const issues = [];
  const name = String(PROFILE.ownerName || '').trim();
  if (!name || /^(?:the owner|your name)$/i.test(name)) issues.push('set PROFILE.ownerName');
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
  if (!PROFILE.about) issues.push('personalize PROFILE.about');
  return issues;
}

module.exports = { PROFILE, text, menuRows, getProfileIssues };
