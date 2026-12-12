// Welcome 2027 with Krishna — admin data endpoint
// GET with x-admin-key header → returns all registrations
const { neon } = require('@neondatabase/serverless');

const TABLE = 'newyear2027_registrations';
const GATEWAY_URL = (process.env.KCM_PAYMENT_GATEWAY_URL || 'https://iskconcoimbatore.com/api/kcm-payment-gateway').replace(/\/$/, '');

function keyMatches(k) {
  const expected = process.env.ADMIN_KEY || 'local-test';
  if (!k) return false;
  if (typeof crypto !== 'undefined' && crypto.timingSafeEqual) {
    try {
      const a = Buffer.from(k), b = Buffer.from(expected);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    } catch { return false; }
  }
  return k === expected;
}

async function list() {
  const sql = process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null;
  if (!sql) return [];
  try {
    return await sql.query(`select * from ${TABLE} order by id desc limit 1000`);
  } catch (err) {
    if (/relation.*does not exist|undefined_table/i.test(err.message)) return [];
    throw err;
  }
}

async function syncRow(row) {
  if (row.status === 'paid' || !row.session_id || !process.env.KCM_PAYMENT_GATEWAY_SECRET) return row;
  try {
    const res = await fetch(`${GATEWAY_URL}/checkout/sessions/${encodeURIComponent(row.session_id)}`, {
      headers: { Authorization: `Bearer ${process.env.KCM_PAYMENT_GATEWAY_SECRET}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return row;
    const json = await res.json();
    if (json.success === false) return row;
    return { ...row, status: json.status || row.status, receipt_id: json.receipt_id || row.receipt_id };
  } catch { return row; }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.' });
  if (!keyMatches(req.headers['x-admin-key'])) return res.status(401).json({ error: 'Incorrect staff key.' });

  try {
    const rows = await list();
    // Sync the latest 30 unpaid rows against the gateway
    const synced = await Promise.all(rows.map((r, i) => (i < 30 ? syncRow(r) : r)));
    return res.status(200).json({ registrations: synced, hasDb: Boolean(process.env.NEON_DATABASE_URL) });
  } catch (err) {
    console.error('ny27-admin error:', err.message);
    return res.status(500).json({ error: 'Could not load records: ' + err.message });
  }
};
