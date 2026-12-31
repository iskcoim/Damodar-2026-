// Welcome 2027 — gate check-in (staff console, permission "scan_tickets").
// A booking can enter all together or in parts, but never more people than it has: the UPDATE below only succeeds
// while the number inside is still the one staff saw, so two phones approving at once can never count people twice.
const A = require('./ny27-auth');
const D = require('./ny27-db');
const P = require('./ny27-passes');

const REF = /^NY-[A-F0-9]{10}$/;
const mask = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 6 ? `${d.slice(0, 2)}••••${d.slice(-4)}` : ''; };
const view = (r) => ({
  reference: r.reference, name: r.name, ticket: D.kindLabel(r.ticket), seats: Number(r.seats) || 1, participants: r.participants || r.name,
  volunteer: r.volunteer || null, // voucher passes: decides the wristband colour
  phone: mask(r.phone), kind: r.group ? `${r.group}` : r.status === 'free' ? 'Donor pass' : 'Paid', status: r.status,
  used_at: r.checked_in_at || null, used_by: r.checked_in_by || null,
  entered: D.entered(r), remaining: (Number(r.seats) || 1) - D.entered(r),
});
const stateOf = (r) => (D.entered(r) >= (Number(r.seats) || 1) ? 'used' : D.entered(r) ? 'partial' : 'valid');

async function load(sql, ref) {
  let r = (await sql.query(`select * from ${D.TABLE} where reference = $1 limit 1`, [ref]))[0];
  if (!r) return P.find(sql, ref); // a voucher pass
  // Paid just now but the database has not caught up yet? Ask the payment gateway before turning someone away.
  if (r && (r.status === 'created' || r.status === 'failed') && r.session_id && process.env.KCM_PAYMENT_GATEWAY_SECRET) {
    const save = (reference, f) => sql.query(
      `update ${D.TABLE} set status = $1, receipt_id = $2, payment_id = $3, paid_at = $4, failure_reason = $5 where reference = $6 and status in ('created','failed')`,
      [f.status, f.receipt_id, f.payment_id, f.paid_at, f.failure_reason, reference]);
    // Required here, not at the top: the console function also loads this file.
    const { syncRows } = require('../api/newyear2027-console');
    try { r = (await syncRows([r], save)).rows[0]; } catch (e) { console.error('ny27-checkin sync:', e.message); }
  }
  return r;
}
const valid = (r) => r && ['paid', 'free', 'voucher'].includes(r.status);

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const user = await A.currentUser(req);
    if (!user) return res.status(401).json({ error: 'Please sign in.' });
    if (!user.perms.includes('scan_tickets')) return res.status(403).json({ error: 'You do not have access to ticket scanning.' });
    const sql = D.getSql();
    if (!sql) return res.status(503).json({ error: 'No database is connected here.' });
    await D.ensureCheckinColumns(sql);
    if (A.throttled(`scan:${user.id}`, 1500, 3600000)) return res.status(429).json({ error: 'Too many scans. Please wait a moment.' });

    if (req.method === 'GET') {
      const q = req.query || {};
      if (q.stats !== undefined) {
        await P.ensure(sql);
        const totals = (from) => sql.query(`select count(*)::int as b, coalesce(sum(seats),0)::int as p, count(checked_in_at)::int as ib,
          coalesce(sum(case when checked_in_at is null then 0 else coalesce(entered_count, seats) end),0)::int as ip from ${from}`);
        const [a] = await totals(`${D.TABLE} where status in ('paid','free')`), [z] = await totals(P.TABLE);
        const t = { b: a.b + z.b, p: a.p + z.p, ib: a.ib + z.ib, ip: a.ip + z.ip };
        const bookings = await sql.query(`select name, seats, ticket, checked_in_at, checked_in_by, entered_count from ${D.TABLE}
          where checked_in_at is not null order by checked_in_at desc limit 15`);
        const passes = (await sql.query(`select name, seats, type, checked_in_at, checked_in_by, entered_count from ${P.TABLE}
          where checked_in_at is not null order by checked_in_at desc limit 15`))
          .map((r) => ({ ...r, ticket: 'Voucher Pass' }));
        const recent = bookings.concat(passes).sort((x, y) => new Date(y.checked_in_at) - new Date(x.checked_in_at)).slice(0, 15);
        return res.status(200).json({ totalBookings: t.b, totalPeople: t.p, admittedBookings: t.ib, admittedPeople: t.ip,
          recent: recent.map((r) => ({ name: r.name, seats: Number(r.seats) || 1, entered: D.entered(r), ticket: D.kindLabel(r.ticket), at: r.checked_in_at, by: r.checked_in_by })) });
      }
      const ref = String(q.ref || '').trim().toUpperCase();
      if (!REF.test(ref)) return res.status(404).json({ state: 'invalid', error: 'This is not a valid ticket.' });
      const r = await load(sql, ref);
      if (!r) return res.status(404).json({ state: 'invalid', error: 'Ticket not found.' });
      if (!valid(r)) return res.status(200).json({ state: 'unconfirmed', ...view(r) });
      return res.status(200).json({ state: stateOf(r), ...view(r) });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const ref = String(b.ref || '').trim().toUpperCase();
    if (!REF.test(ref)) return res.status(404).json({ state: 'invalid', error: 'This is not a valid ticket.' });

    if (b.action !== 'admit') return res.status(400).json({ error: 'Unknown action.' });

    const r = await load(sql, ref);
    if (!r) return res.status(404).json({ state: 'invalid', error: 'Ticket not found.' });
    if (!valid(r)) return res.status(409).json({ state: 'unconfirmed', error: 'Payment is not confirmed for this ticket.', ...view(r) });
    const seats = Number(r.seats) || 1, inside = D.entered(r), left = seats - inside;
    const table = r.table || D.TABLE, onlyConfirmed = r.table ? '' : " and status in ('paid','free')";
    const refuse = async (error) => {
      const now = (await load(sql, ref)) || r;
      return res.status(409).json({ state: stateOf(now), error, ...view(now) });
    };
    if (left <= 0) return refuse('This ticket has already been used.');
    // No number given means everyone still outside.
    const count = b.count === undefined ? left : Number(b.count);
    if (!Number.isInteger(count) || count < 1) return res.status(400).json({ error: 'Choose how many people are entering.' });
    const changed = 'Someone else just approved this ticket. Check the numbers and try again.';
    if (b.seen !== undefined && Number(b.seen) !== inside) return refuse(changed);
    if (count > left) return refuse(`Only ${left} left to enter on this ticket.`);
    const done = await sql.query(
      `update ${table} set entered_count = $4, checked_in_at = now(), checked_in_by = $2, checked_in_by_id = $3
       where reference = $1${onlyConfirmed}
         and (case when checked_in_at is null then 0 else coalesce(entered_count, seats) end) = $5 returning *`,
      [ref, user.name, String(user.id), inside + count, inside]);
    if (!done.length) return refuse(changed);
    console.log(`ny27-checkin ${ref} admitted ${count} of ${seats} by ${user.email}`);
    return res.status(200).json({ ok: true, state: 'admitted', admitted: count, ...view({ ...r, ...done[0] }) });
  } catch (err) {
    console.error('ny27-checkin error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};
