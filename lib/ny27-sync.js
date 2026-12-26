// Welcome 2027 — payment check run by a timer every minute, so a guest who paid but closed the page before the
// thank-you screen still gets their ticket. GET or POST /api/newyear2027-sync with the secret in header x-api-key.
// The secret is NY27_SYNC_KEY if set, otherwise the key already shared with the IT team (NY27_WHATSAPP_API_KEY).
// The reply holds counts only, never anyone's details.
const crypto = require('crypto');
const D = require('./ny27-db');
const { sendTicket, retryFailed } = require('./ny27-whatsapp');

// After the event there is nothing left to check: the database is left alone even if the timer keeps running.
const EVENT_OVER = Date.parse('2027-01-01T00:00:00+05:30');
const LOOK_BACK_HOURS = 48;

const secret = () => process.env.NY27_SYNC_KEY || process.env.NY27_WHATSAPP_API_KEY || '';
const same = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  const key = secret();
  if (!key || !same(String(req.headers['x-api-key'] || ''), key)) return res.status(401).json({ error: 'Not allowed.' });
  if (Date.now() >= EVENT_OVER) return res.status(200).json({ ok: true, eventOver: true });
  try {
    const sql = D.getSql();
    if (!sql || !process.env.KCM_PAYMENT_GATEWAY_SECRET) return res.status(503).json({ error: 'Payment check is not available here.' });
    const since = new Date(Date.now() - LOOK_BACK_HOURS * 3600000).toISOString();
    const rows = await sql.query(
      `select * from ${D.TABLE} where status in ('created', 'failed') and session_id is not null and created_at >= $1
       order by id desc limit 100`, [since]);
    let paid = 0;
    // Only ever move an order forward from unpaid; a paid order is never touched.
    const save = async (reference, f) => {
      if (f.status === 'paid' && !f.receipt_id) return; // paid only once the receipt exists
      await sql.query(
        `update ${D.TABLE} set status = $1, receipt_id = $2, payment_id = $3, paid_at = $4, failure_reason = $5
         where reference = $6 and status in ('created', 'failed')`,
        [f.status, f.receipt_id, f.payment_id, f.paid_at, f.failure_reason, reference]);
      if (f.status === 'paid') { paid++; await sendTicket(reference, req); } // sends once, and logs it
    };
    // Required here, not at the top: the console function also loads this file.
    const { syncRows } = require('../api/newyear2027-console');
    await syncRows(rows, save);
    await retryFailed(req); // messages that did not go the first time
    return res.status(200).json({ ok: true, checked: rows.length, paid });
  } catch (err) {
    console.error('ny27-sync error:', err.message);
    return res.status(500).json({ error: 'The check did not finish.' });
  }
};
