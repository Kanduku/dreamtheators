const { PROFILE, text } = require('./content');

const FAQ = [
  {
    q: 'Who are you?',
    a: () => text.identity,
  },
  {
    q: 'What do you do?',
    a: () => text.help(),
  },
  {
    q: 'How can I contact you?',
    a: () => text.contact(),
  },
  {
    q: 'When are you available?',
    a: () => `${PROFILE.availability || 'I don’t have confirmed reply hours to share.'} For an appointment, send your preferred date and time; Nagendra must confirm the slot.`,
  },
  {
    q: 'Pricing',
    a: () => PROFILE.pricing
      ? `The verified pricing information I have is: ${typeof PROFILE.pricing === 'string' ? PROFILE.pricing : JSON.stringify(PROFILE.pricing)}`
      : 'I don’t have verified pricing information. I can pass your question to Nagendra for a current quote.',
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
