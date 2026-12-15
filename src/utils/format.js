/** Mask a phone number for logs: keep the first 2 and last 2 digits. */
const maskPhone = (value) => {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return '-';
  if (digits.length <= 4) return '*'.repeat(digits.length);
  return `${digits.slice(0, 2)}${'*'.repeat(digits.length - 4)}${digits.slice(-2)}`;
};

module.exports = { maskPhone };
