// Festival of Gratitude — Homage / Offering submissions
const crypto = require('crypto');
const { neon } = require('@neondatabase/serverless');

const getSql = () => process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null;
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const hasLink = (v) => /(https?:\/\/|www\.|\.(com|net|org|ru|xyz|top|info)\b)/i.test(v);

async function insertOffering(row) {
  const sql = getSql();
  if (!sql) { console.log('No DB. Offering row:', JSON.stringify({ ...row, photo_base64: row.photo_base64 ? '[photo]' : null })); return; }
  await sql`insert into hhbvsm_offerings
    (reference, name, phone, city, offering_text, photo_base64, created_at)
    values (${row.reference}, ${row.name}, ${row.phone ?? null}, ${row.city ?? null}, ${row.offering_text}, ${row.photo_base64 ?? null}, now())`;
}

module.exports = async function handler(req, res) {
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });

    const body = req.body && typeof req.body === 'object' ? req.body : {};

    if (clean(body.website, 200)) return res.status(200).json({ ok: true });

    const name  = clean(body.name, 120);
    const phone = clean(body.phone, 20);
    const city  = clean(body.city, 80);
    const offering_text = clean(body.offering_text, 3000);
    const photo_base64 = body.photo_base64 ? String(body.photo_base64).slice(0, 3_000_000) : null;

    if (name.length < 2)             return res.status(400).json({ error: 'Please enter your name.' });
    if (hasLink(name))               return res.status(400).json({ error: 'Please check your name.' });
    if (phone && !/^[6-9]\d{9}$/.test(phone.replace(/\D/g, '').slice(-10))) return res.status(400).json({ error: 'Please enter a valid mobile number.' });
    if (offering_text.length < 10)   return res.status(400).json({ error: 'Please write at least a few words for your offering.' });
    if (hasLink(offering_text))      return res.status(400).json({ error: 'Please check your offering text.' });

    const reference = `OF-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    await insertOffering({ reference, name, phone: phone || null, city: city || null, offering_text, photo_base64 }).catch(
      (err) => console.error('DB insert offering:', err.message)
    );

    return res.status(200).json({ ok: true, reference });
  } catch (err) {
    console.error('Offering handler error:', err.message);
    return res.status(500).json({ error: 'Sorry, something went wrong. Please try again.' });
  }
};
