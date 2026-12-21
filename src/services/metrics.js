const counters = {
  messagesIn: 0,
  messagesHandled: 0,
  messageFlowCompleted: 0,
  messageFlowAbandoned: 0,
  rateLimited: 0,
  deliveryFailures: 0,
  apiFailures: 0,
  messages: 0, // "leave a message" submissions saved
  aiReplies: 0,
  aiFailures: 0,
  transcriptions: 0,
  handoffs: 0,
  followupsSent: 0,
  groupSkips: 0,
  duplicateMessagesSkipped: 0,
  messagesIgnored: 0,
  noticesThrottled: 0,
};

const inc = (key, amount = 1) => {
  if (Object.prototype.hasOwnProperty.call(counters, key)) counters[key] += amount;
};

const snapshot = () => ({ ...counters });

const reset = () => {
  for (const key of Object.keys(counters)) counters[key] = 0;
};

module.exports = { inc, snapshot, reset };
