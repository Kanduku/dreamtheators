const MAX_YEARS_AHEAD = 2;

/** Parse a customer-typed date and require it to be a real, future date. */
function parseBookingDate(input) {
  const value = String(input || '').trim();
  if (!value) return null;

  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;

  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const latest = new Date(today);
  latest.setFullYear(latest.getFullYear() + MAX_YEARS_AHEAD);
  if (date < today || date > latest) return null;

  const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return {
    iso,
    display: date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }),
  };
}

/** Minutes since midnight for the end time of a slot like "11:00 AM – 12:30 PM". */
function slotEndMinutes(slot) {
  const matches = [...String(slot || '').matchAll(/(\d{1,2}):(\d{2})\s*(AM|PM)/gi)];
  if (!matches.length) return null;
  const last = matches[matches.length - 1];
  let hours = Number(last[1]) % 12;
  if (/pm/i.test(last[3])) hours += 12;
  return hours * 60 + Number(last[2]);
}

/** True when the slot's end time on the given date is already in the past. */
function isSlotPast(dateIso, slot) {
  const end = slotEndMinutes(slot);
  if (end === null || !dateIso) return false;
  const [year, month, day] = dateIso.split('-').map(Number);
  const endsAt = new Date(year, month - 1, day, 0, 0, 0, 0);
  endsAt.setMinutes(end);
  return endsAt.getTime() < Date.now();
}

module.exports = { parseBookingDate, isSlotPast, slotEndMinutes };
