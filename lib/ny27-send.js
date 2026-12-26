// Welcome 2027 — "Send ticket" button in the staff console: sends the WhatsApp ticket again, as often as needed
// (guests delete messages). POST { ref }. Staff may only send bookings they are allowed to see.
const A = require('./ny27-auth');
const D = require('./ny27-db');
const { sendTicket } = require('./ny27-whatsapp');

const REF = /^NY-[A-F0-9]{10}$/;

const allowed = (user, r) => user.role === 'super'
  || (user.perms.includes('conversions') && r.status === 'paid')
  || (user.perms.includes('free_passes') && r.status === 'free')
  || (user.perms.includes('manual_bookings') && r.page_source === 'manual' && String(r.booked_by_id) === String(user.id));

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  try {
    const user = await A.currentUser(req);
    if (!user) return res.status(401).json({ error: 'Please sign in again.' });
    const ref = String((req.body && req.body.ref) || '').trim().toUpperCase();
    if (!REF.test(ref)) return res.status(404).json({ error: 'Booking not found.' });
    const sql = D.getSql();
    if (!sql) return res.status(503).json({ error: 'Sending is not available here (no database).' });
    const r = (await sql.query(`select * from ${D.TABLE} where reference = $1 limit 1`, [ref]))[0];
    if (!r || (r.status !== 'paid' && r.status !== 'free')) return res.status(404).json({ error: 'Booking not found, or not paid yet.' });
    if (!allowed(user, r)) return res.status(403).json({ error: 'You do not have access to this booking.' });
    // No limit per booking; this only stops a runaway loop.
    if (A.throttled(`send:${user.id}`, 300, 3600000)) return res.status(429).json({ error: 'Too many messages in an hour. Please wait a little.' });
    const result = await sendTicket(ref, req, { resend: true });
    if (result === 'sent') return res.status(200).json({ ok: true });
    if (result === 'off') return res.status(503).json({ error: 'Automatic WhatsApp is not connected yet.' });
    return res.status(502).json({ error: 'WhatsApp did not accept the message. Please try again.' });
  } catch (err) {
    console.error('ny27-send error:', err.message);
    return res.status(500).json({ error: 'Could not send. Please try again.' });
  }
};
