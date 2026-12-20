const { PROFILE } = require('./content');

const FAQ = [
  {
    q: 'Who are you?',
    a: () => `${PROFILE.ownerName} (${PROFILE.role}, ${PROFILE.location}). ${PROFILE.about}`,
  },
  {
    q: 'What do you do / services?',
    a: () => `I can help with projects and inquiries related to ${PROFILE.role}. For specific scope, pricing, or timelines, I can take a message for the owner.`,
  },
  {
    q: 'How can I contact you?',
    a: () => `Email: ${PROFILE.contact.email}. Website: ${PROFILE.contact.website}. You can also type "message" to leave a note.`,
  },
  {
    q: 'Availability',
    a: () => `${PROFILE.availability}`,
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
