// Festival of Gratitude — admin data endpoint
// GET with x-admin-key header → returns offerings + donations
const { neon } = require('@neondatabase/serverless');

const getSql = () => process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null;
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

async function list(table) {
  const sql = getSql();
  if (!sql) return [];
  try {
    return await sql.query(`select * from ${table} order by id desc limit 500`);
  } catch (err) {
    if (/relation.*does not exist|undefined_table/i.test(err.message)) return [];
    throw err;
  }
}

async function syncDonation(d) {
  if (d.status === 'paid' || !d.session_id || !process.env.KCM_PAYMENT_GATEWAY_SECRET) return d;
  try {
    const res = await fetch(`${GATEWAY_URL}/checkout/sessions/${encodeURIComponent(d.session_id)}`, {
      headers: { Authorization: `Bearer ${process.env.KCM_PAYMENT_GATEWAY_SECRET}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return d;
    const json = await res.json();
    if (json.success === false) return d;
    return { ...d, status: json.status || d.status, receipt_id: json.receipt_id || d.receipt_id };
  } catch { return d; }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.' });
  if (!keyMatches(req.headers['x-admin-key'])) return res.status(401).json({ error: 'Incorrect staff key.' });

  const hasDb = Boolean(process.env.NEON_DATABASE_URL);
  try {
    const [offerings, donations] = await Promise.all([
      list('hhbvsm_offerings'),
      list('festival_gratitude_donations'),
    ]);
    const synced = await Promise.all(donations.map((d, i) => (i < 30 ? syncDonation(d) : d)));
    return res.status(200).json({ offerings, donations: synced, hasDb });
  } catch (err) {
    console.error('hhbvsm-admin error:', err.message);
    return res.status(500).json({ error: 'Could not load records: ' + err.message });
  }
};
