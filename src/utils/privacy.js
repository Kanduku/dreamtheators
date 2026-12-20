const REDACTED = '[redacted]';

function passesLuhn(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

function redactSensitiveText(value) {
  let text = String(value || '');
  text = text.replace(/\b(password|passcode|passphrase|secret)\s*(?:is|:|=)\s*["']?([^\s,"';]+)["']?/gi, `$1: ${REDACTED}`);
  text = text.replace(/\b(otp(?:\s+code)?|one[-\s]?time password|verification code)\s*(?:is|:|=|#)?\s*["']?([A-Z0-9-]{4,10})["']?/gi, `$1: ${REDACTED}`);
  text = text.replace(/\b(cvv|cvc|security code)\s*(?:is|:|=|#)?\s*\d{3,4}\b/gi, `$1: ${REDACTED}`);
  text = text.replace(/\b(?:credit|debit)?\s*card(?:\s*(?:number|no\.?))?\s*(?:is|:|=|#)?\s*((?:\d[ -]?){13,19})\b/gi, (_match, number) => (
    passesLuhn(number) ? `card number: ${REDACTED}` : `card number: ${number}`
  ));
  return text.replace(/\b(?:\d[ -]?){13,19}\b/g, (number) => (
    passesLuhn(number) ? REDACTED : number
  ));
}

function sanitizeIncomingMessage(message) {
  const safe = structuredClone(message);
  if (safe.text?.body) safe.text.body = redactSensitiveText(safe.text.body);
  for (const type of ['image', 'video', 'document']) {
    if (safe[type]?.caption) safe[type].caption = redactSensitiveText(safe[type].caption);
  }
  return safe;
}

module.exports = { redactSensitiveText, sanitizeIncomingMessage };
