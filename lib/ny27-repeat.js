// Repeat booking: Event Only again at ₹199.
// Only for a booking that was itself paid at the old ₹199 rate, and only once for each mobile number.
const EVENT_SCHEME = '2-53';
const EVENT_PRICE = 299;  // Event Only from 30 December 2026
const REPEAT_PRICE = 199;
// Event Only (a repeat booking too) can be booked only once this many participants have paid: online plus manual,
// the same people as "Confirmed participants" on the dashboard. Donor passes count too; vouchers do not.
// Public booking is closed. Only the super admin, and staff the super admin ticks "Book after closing", can still book.
// NY27_BOOKINGS=open opens it again.
const BOOKINGS_CLOSED = process.env.NY27_BOOKINGS !== 'open';
const CLOSED_PUBLIC = 'We are sorry, bookings are now closed. Thank you for your wonderful response.';
const CLOSED_STAFF = 'Bookings are closed. Only the super admin, or staff the super admin allows, can book now.';
const mayBook = (user) => !BOOKINGS_CLOSED || user.role === 'super' || user.perms.includes('late_booking');
const EVENT_OPENS_AT = 1000;
const CLOSED = `Event Only opens when ${EVENT_OPENS_AT.toLocaleString('en-IN')} participants have booked.`;
// Counted over the whole table, not just the latest rows the dashboard lists.
async function participants(sql) {
  const r = await sql.query(`select coalesce(sum(seats), 0)::int as n from newyear2027_registrations where status in ('paid', 'free')`);
  return (r[0] && Number(r[0].n)) || 0;
}

const digits = (p) => String(p || '').replace(/\D/g, '').slice(-10);
// Under ₹299 a person means it was booked at ₹199. A repeat booking cannot be repeated again.
const atOldPrice = (r) => r.status === 'paid' && r.scheme_id === EVENT_SCHEME && !r.repeat_of
  && Number(r.amount) > 0 && Number(r.amount) < EVENT_PRICE * (Number(r.seats) || 1);
// The mobile numbers that have already had their one repeat.
const usedBy = (rows) => new Set(rows.filter((r) => r.repeat_of).map((r) => digits(r.phone)));
const mayRepeat = (r, used) => atOldPrice(r) && !used.has(digits(r.phone));

module.exports = { BOOKINGS_CLOSED, CLOSED_PUBLIC, CLOSED_STAFF, mayBook, EVENT_PRICE, REPEAT_PRICE, EVENT_OPENS_AT, CLOSED, participants, digits, atOldPrice, usedBy, mayRepeat };
