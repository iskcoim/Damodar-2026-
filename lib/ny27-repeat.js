// Repeat booking: Event Only again at ₹199.
// Only for a booking that was itself paid at the old ₹199 rate, and only once for each mobile number.
const EVENT_SCHEME = '2-53';
const EVENT_PRICE = 299;  // Event Only from 30 December 2026
const REPEAT_PRICE = 199;

const digits = (p) => String(p || '').replace(/\D/g, '').slice(-10);
// Under ₹299 a person means it was booked at ₹199. A repeat booking cannot be repeated again.
const atOldPrice = (r) => r.status === 'paid' && r.scheme_id === EVENT_SCHEME && !r.repeat_of
  && Number(r.amount) > 0 && Number(r.amount) < EVENT_PRICE * (Number(r.seats) || 1);
// The mobile numbers that have already had their one repeat.
const usedBy = (rows) => new Set(rows.filter((r) => r.repeat_of).map((r) => digits(r.phone)));
const mayRepeat = (r, used) => atOldPrice(r) && !used.has(digits(r.phone));

module.exports = { EVENT_PRICE, REPEAT_PRICE, digits, atOldPrice, usedBy, mayRepeat };
