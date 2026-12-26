// Welcome 2027 — gate check-in (staff console, permission "scan_tickets").
// A ticket is admitted ONCE: the UPDATE below only succeeds while checked_in_at is empty, so two phones scanning the
// same ticket at the same moment can never both admit it. The whole booking (all its people) is admitted together.
const A = require('./ny27-auth');
const D = require('./ny27-db');

const REF = /^NY-[A-F0-9]{10}$/;
const mask = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 6 ? `${d.slice(0, 2)}••••${d.slice(-4)}` : ''; };
const view = (r) => ({
  reference: r.reference, name: r.name, ticket: D.kindLabel(r.ticket), seats: Number(r.seats) || 1, participants: r.participants || r.name,
  phone: mask(r.phone), kind: r.status === 'free' ? 'Donor pass' : 'Paid', status: r.status,
  used_at: r.checked_in_at || null, used_by: r.checked_in_by || null,
});

async function load(sql, ref) {
  let r = (await sql.query(`select * from ${D.TABLE} where reference = $1 limit 1`, [ref]))[0];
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
const valid = (r) => r && (r.status === 'paid' || r.status === 'free');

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
        const t = (await sql.query(`select count(*)::int as b, coalesce(sum(seats),0)::int as p, count(checked_in_at)::int as ib,
          coalesce(sum(case when checked_in_at is not null then seats else 0 end),0)::int as ip from ${D.TABLE} where status in ('paid','free')`))[0];
        const recent = await sql.query(`select name, seats, ticket, checked_in_at, checked_in_by from ${D.TABLE}
          where checked_in_at is not null order by checked_in_at desc limit 15`);
        return res.status(200).json({ totalBookings: t.b, totalPeople: t.p, admittedBookings: t.ib, admittedPeople: t.ip,
          recent: recent.map((r) => ({ name: r.name, seats: Number(r.seats) || 1, ticket: D.kindLabel(r.ticket), at: r.checked_in_at, by: r.checked_in_by })) });
      }
      const ref = String(q.ref || '').trim().toUpperCase();
      if (!REF.test(ref)) return res.status(404).json({ state: 'invalid', error: 'This is not a valid ticket.' });
      const r = await load(sql, ref);
      if (!r) return res.status(404).json({ state: 'invalid', error: 'Ticket not found.' });
      if (!valid(r)) return res.status(200).json({ state: 'unconfirmed', ...view(r) });
      return res.status(200).json({ state: r.checked_in_at ? 'used' : 'valid', ...view(r) });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const ref = String(b.ref || '').trim().toUpperCase();
    if (!REF.test(ref)) return res.status(404).json({ state: 'invalid', error: 'This is not a valid ticket.' });

    if (b.action === 'undo') {
      if (user.role !== 'super') return res.status(403).json({ error: 'Only the super admin can undo a check-in.' });
      const u = await sql.query(`update ${D.TABLE} set checked_in_at = null, checked_in_by = null, checked_in_by_id = null where reference = $1 and checked_in_at is not null returning *`, [ref]);
      return u.length ? res.status(200).json({ ok: true, state: 'valid', ...view(u[0]) }) : res.status(409).json({ error: 'This ticket was not checked in.' });
    }
    if (b.action !== 'admit') return res.status(400).json({ error: 'Unknown action.' });

    const r = await load(sql, ref);
    if (!r) return res.status(404).json({ state: 'invalid', error: 'Ticket not found.' });
    if (!valid(r)) return res.status(409).json({ state: 'unconfirmed', error: 'Payment is not confirmed for this ticket.', ...view(r) });
    const done = await sql.query(
      `update ${D.TABLE} set checked_in_at = now(), checked_in_by = $2, checked_in_by_id = $3
       where reference = $1 and status in ('paid','free') and checked_in_at is null returning *`, [ref, user.name, String(user.id)]);
    if (!done.length) {
      const again = (await sql.query(`select * from ${D.TABLE} where reference = $1`, [ref]))[0] || r;
      return res.status(409).json({ state: 'used', error: 'This ticket has already been used.', ...view(again) });
    }
    console.log(`ny27-checkin ${ref} admitted by ${user.email} (${done[0].seats} people)`);
    return res.status(200).json({ ok: true, state: 'admitted', ...view(done[0]) });
  } catch (err) {
    console.error('ny27-checkin error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};
