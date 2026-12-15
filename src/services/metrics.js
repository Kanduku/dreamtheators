const counters = {
  messagesIn: 0,
  deliveryFailures: 0,
  apiFailures: 0,
  bookings: 0,
};

const inc = (key, amount = 1) => {
  if (Object.prototype.hasOwnProperty.call(counters, key)) counters[key] += amount;
};

const snapshot = () => ({ ...counters });

module.exports = { inc, snapshot };
