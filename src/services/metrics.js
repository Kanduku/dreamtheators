const counters = {
  messagesIn: 0,
  deliveryFailures: 0,
  apiFailures: 0,
  messages: 0, // "leave a message" submissions saved
};

const inc = (key, amount = 1) => {
  if (Object.prototype.hasOwnProperty.call(counters, key)) counters[key] += amount;
};

const snapshot = () => ({ ...counters });

module.exports = { inc, snapshot };
