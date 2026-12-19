// Single source of truth for your personal bot's content.
// WhatsApp formatting: *bold*  _italic_  (markdown headers/tables are not supported).
const LINE = '━━━━━━━━━━━━━━━━━━';

const PROFILE = {
  botName: 'My Personal Assistant',
  ownerName: 'Your Name', // <-- change this to your name
  tagline: 'Personal WhatsApp assistant',
  intro: "Hey! 👋 I'm the personal assistant here. I can share a bit about the owner and help you leave a message.",
  about: "Hi, I'm Your Name. I build things, learn fast, and love working on interesting ideas. Use this bot to know more or to reach me directly.",
  role: 'Developer / Creator',
  location: 'India',
  availability: 'Usually replies within a few hours.',
  contact: {
    email: 'your@email.com',
    phone: '+91 XXXXXXXXXX',
    website: 'https://your-website.com',
  },
  socials: [
    { label: 'GitHub', value: 'https://github.com/yourname' },
    { label: 'LinkedIn', value: 'https://linkedin.com/in/yourname' },
    { label: 'Instagram', value: 'https://instagram.com/yourname' },
  ],
  projects: [
    { name: 'Project One', desc: 'Short description of what it does.', link: 'https://example.com' },
    { name: 'Project Two', desc: 'Short description of what it does.', link: 'https://example.com' },
  ],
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

  fallback: `I didn't quite catch that 🙏\n\nI can help with:\n• *about* - know about the owner\n• *projects* - see work/projects\n• *contact* - contact & socials\n• *message* - leave a note for the owner\n\nType *menu* for options, or just ask your question in your own words.`,

  footer: `✨ *${PROFILE.botName}*`,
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
