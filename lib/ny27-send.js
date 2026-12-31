// Welcome 2027 — WhatsApp buttons in the staff console. POST { ref, kind, via, again }.
//   kind 'ticket' (default): "Send ticket" sends the ticket again, as often as needed (guests delete messages).
//   kind 'followup': "Send now" on Leads reminds someone who did not finish booking.
//   via 'hand': staff opened WhatsApp to send it themselves; nothing is sent from here, it is only logged.
// Staff may only send for bookings they are allowed to see.
const A = require('./ny27-auth');
const D = require('./ny27-db');
const Log = require('./ny27-log');
const { sendTicket, sendFollowup } = require('./ny27-whatsapp');
const R = require('./ny27-repeat');

const REF = /^NY-[A-F0-9]{10}$/;

const booked = (r) => r.status === 'paid' || r.status === 'free';
const allowed = (user, r, kind) => user.role === 'super'
  || (kind === 'followup' ? user.perms.includes('leads')
    : (user.perms.includes('conversions') && r.status === 'paid')
      || (user.perms.includes('free_passes') && r.status === 'free')
      || (user.perms.includes('manual_bookings') && r.page_source === 'manual' && String(r.booked_by_id) === String(user.id)));

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  try {
    const user = await A.currentUser(req);
    if (!user) return res.status(401).json({ error: 'Please sign in again.' });
    const body = req.body || {};
    const ref = String(body.ref || '').trim().toUpperCase();
    const kind = body.kind === 'followup' ? 'followup' : 'ticket';
    if (!REF.test(ref)) return res.status(404).json({ error: 'Booking not found.' });
    const sql = D.getSql();
    if (!sql) return res.status(503).json({ error: 'Sending is not available here (no database).' });
    const r = (await sql.query(`select * from ${D.TABLE} where reference = $1 limit 1`, [ref]))[0];
    if (!r || (kind === 'ticket' && !booked(r))) return res.status(404).json({ error: 'Booking not found, or not paid yet.' });
    if (!allowed(user, r, kind)) return res.status(403).json({ error: 'You do not have access to this booking.' });
    if (kind === 'ticket' && D.entered(r) >= (Number(r.seats) || 1)) return res.status(409).json({ error: 'Everyone on this booking has entered. No ticket was sent.' });
    // Never remind someone who has booked since the page was opened.
    if (kind === 'followup' && R.BOOKINGS_CLOSED) return res.status(409).json({ error: 'Bookings are closed, so no reminder is sent.' });
    if (kind === 'followup') {
      const done = await sql.query(`select reference from ${D.TABLE} where phone = $1 and status in ('paid', 'free') limit 1`, [r.phone]);
      if (done.length) return res.status(409).json({ error: 'This person has already booked. No reminder needed.' });
    }
    // No limit per booking; this only stops a runaway loop.
    if (A.throttled(`send:${user.id}`, 300, 3600000)) return res.status(429).json({ error: 'Too many messages in an hour. Please wait a little.' });
    const by = user.role === 'super' ? 'Super Admin' : user.name;

    if (body.via === 'hand') {
      const line = await Log.add(sql, ref, { kind, how: 'hand', ok: true, by });
      return res.status(200).json({ ok: true, line });
    }
    let result, line = null;
    if (kind === 'followup') ({ result, line } = await sendFollowup(r, req, { resend: Boolean(body.again), by }));
    else result = await sendTicket(ref, req, { resend: true, by, onLog: (l) => { line = l; } });
    if (result === 'sent') return res.status(200).json({ ok: true, line });
    if (result === 'off') return res.status(503).json({ error: 'Automatic WhatsApp is not connected yet.' });
    return res.status(502).json({ error: 'WhatsApp did not accept the message. Please try again.', line });
  } catch (err) {
    console.error('ny27-send error:', err.message);
    return res.status(500).json({ error: 'Could not send. Please try again.' });
  }
};
