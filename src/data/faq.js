const { PROFILE } = require('./content');

const FAQ = [
  {
    q: 'Who are you?',
    a: () => `${PROFILE.ownerName} (${PROFILE.role}, ${PROFILE.location}). ${PROFILE.about}`,
  },
  {
    q: 'What do you do?',
    a: () => "I answer questions about the owner's work, projects, and contact details; pass along messages; and collect appointment requests. Send a preferred date and time for an appointment — the owner must confirm it.",
  },
  {
    q: 'How can I contact you?',
    a: () => `Email: ${PROFILE.contact.email}. Website: ${PROFILE.contact.website}. You can also type "message" to leave a note.`,
  },
  {
    q: 'When are you available?',
    a: () => 'I check messages here as they arrive and reply as soon as I can. For an appointment, send your preferred date and time; the owner must confirm the slot.',
  },
  {
    q: 'Pricing',
    a: () => 'Pricing depends on the project scope. I can pass your requirements to the owner for an accurate quote.',
  },
  {
    q: 'What you do not offer',
    a: () => 'I do not guess unavailable information, make commitments on behalf of the owner, or share private details.',
  },
];

function buildFaqContext() {
  return FAQ.map((item) => `- ${item.q}: ${item.a()}`).join('\n');
}

module.exports = { FAQ, buildFaqContext };
