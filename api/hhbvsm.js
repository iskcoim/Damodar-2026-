// Festival of Gratitude — 69th Appearance Day of HHBVSM
// Seva donations via KCM payment gateway. Pattern follows api/karthikpurnima.js.
const crypto = require('crypto');
const { neon } = require('@neondatabase/serverless');

const FESTIVAL = 'Festival of Gratitude — 69th Appearance Day of HHBVSM';
const SCHEME    = '2-43';
const TABLE     = 'festival_gratitude_donations';

const SEVAS = {
  'festival-1000': { title: 'Festival Arrangements', price: 1000 },
  'festival-2000': { title: 'Festival Arrangements', price: 2000 },
  'festival-3000': { title: 'Festival Arrangements', price: 3000 },
  'festival-4000': { title: 'Festival Arrangements', price: 4000 },
  'festival-5000': { title: 'Festival Arrangements', price: 5000 },
  'prasadam-1000': { title: 'Feast Sponsor', price: 1000 },
  'prasadam-2000': { title: 'Feast Sponsor', price: 2000 },
  'prasadam-3000': { title: 'Feast Sponsor', price: 3000 },
  'prasadam-4000': { title: 'Feast Sponsor', price: 4000 },
  'prasadam-5000': { title: 'Feast Sponsor', price: 5000 },
  'books-1000':    { title: 'Book Distribution', price: 1000 },
  'books-2000':    { title: 'Book Distribution', price: 2000 },
  'books-3000':    { title: 'Book Distribution', price: 3000 },
  'books-4000':    { title: 'Book Distribution', price: 4000 },
  'books-5000':    { title: 'Book Distribution', price: 5000 },
  'maharaj-care-1000': { title: 'Maharaj Care', price: 1000 },
  'maharaj-care-2000': { title: 'Maharaj Care', price: 2000 },
  'maharaj-care-3000': { title: 'Maharaj Care', price: 3000 },
  'maharaj-care-4000': { title: 'Maharaj Care', price: 4000 },
  'maharaj-care-5000': { title: 'Maharaj Care', price: 5000 },
  'custom':        { title: 'Custom Donation',  price: null },
};

const MAX_ATTEMPTS_PER_HOUR = 10;
const GATEWAY_URL = (process.env.KCM_PAYMENT_GATEWAY_URL || 'https://iskconcoimbatore.com/api/kcm-payment-gateway').replace(/\/$/, '');
const siteUrl = () => (process.env.SITE_URL || 'https://events.iskconcoimbatore.com').replace(/\/$/, '');

const getSql = () => process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null;

async function insert(row) {
  const sql = getSql();
  if (!sql) { console.log('No DB. Donation row:', JSON.stringify(row)); return; }
  await sql`insert into festival_gratitude_donations
    (festival, seva, scheme_id, name, phone, email, amount, reference, status)
    values (${row.festival}, ${row.seva}, ${row.scheme_id}, ${row.name}, ${row.phone},
            ${row.email ?? null}, ${row.amount}, ${row.reference}, ${row.status})`;
}

async function recentAttempts(phone) {
  const sql = getSql();
  if (!sql) return 0;
  const since = new Date(Date.now() - 3600000).toISOString();
  const rows = await sql`select count(*)::int as n from festival_gratitude_donations where phone = ${phone} and created_at >= ${since}`;
  return rows[0].n;
}

async function updateDonation(reference, fields) {
  const sql = getSql();
  if (!sql) return;
  if ('failure_reason' in fields) {
    await sql`update festival_gratitude_donations set failure_reason = ${fields.failure_reason} where reference = ${reference}`;
  } else {
    await sql`update festival_gratitude_donations set session_id = ${fields.session_id ?? null}, contact_id = ${fields.contact_id ?? null} where reference = ${reference}`;
  }
}

async function gateway(method, route, body, idempotencyKey) {
  const send = () => fetch(`${GATEWAY_URL}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.KCM_PAYMENT_GATEWAY_SECRET}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  let res;
  try { res = await send(); } catch { res = await send(); }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) throw new Error(`${res.status} ${json.error || 'gateway_error'}: ${json.message || ''}`);
  return json;
}

function pickContact(contacts, name) {
  const n = name.trim().toLowerCase();
  const full = (c) => `${c.first_Name} ${c.last_Name || ''}`.trim().toLowerCase();
  return contacts.find((c) => full(c) === n)
    || contacts.find((c) => c.first_Name.trim().toLowerCase() === n.split(/\s+/)[0])
    || contacts[0];
}

async function startPayment(row, seva) {
  const mobileNo = row.phone.replace(/\D/g, '').slice(-10);
  const { contacts } = await gateway('POST', '/contacts/resolve',
    { mobileNo, first_Name: row.name, email: row.email || '' },
    `fg-contact-${row.reference}`);
  const contact = pickContact(contacts, row.name);
  const session = await gateway('POST', '/checkout/sessions', {
    contact_id: contact.contact_id,
    mobileNo,
    first_Name: row.name,
    email: row.email || '',
    return_url: `${siteUrl()}/hhbvsm/thankyou?ref=${row.reference}`,
    items: [{ scheme_id: SCHEME, quantity: 1, amount_rupees: row.amount }],
    remarks: `${row.reference} | ${FESTIVAL} | ${seva.title}`,
  }, `fg-checkout-${row.reference}`);
  const charged = Math.round(session.order.amount / 100);
  await updateDonation(row.reference, { session_id: session.session_id, contact_id: contact.contact_id }).catch(() => {});
  if (charged !== row.amount) throw new Error(`price mismatch: form ${row.amount}, gateway ${charged}`);
  return session.checkout;
}

const clean    = (v, max) => String(v ?? '').trim().slice(0, max);
const isMobile = (v) => /^[0-9+\-\s]{10,15}$/.test(v);
const isEmail  = (v) => /^\S+@\S+\.\S+$/.test(v);
const hasLink  = (v) => /(https?:\/\/|www\.|\.(com|net|org|ru|xyz|top|info)\b)/i.test(v);
const validIN  = (p) => /^[6-9]\d{9}$/.test(p.replace(/\D/g, '').slice(-10));

async function getDonation(reference) {
  const sql = getSql();
  if (!sql) return null;
  const rows = await sql`select * from festival_gratitude_donations where reference = ${reference} limit 1`;
  return rows[0] || null;
}

async function syncStatus(d) {
  if (d.status === 'paid' || !d.session_id || !process.env.KCM_PAYMENT_GATEWAY_SECRET) return d;
  try {
    const res = await fetch(`${GATEWAY_URL}/checkout/sessions/${encodeURIComponent(d.session_id)}`, {
      headers: { Authorization: `Bearer ${process.env.KCM_PAYMENT_GATEWAY_SECRET}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return d;
    const json = await res.json();
    return { ...d, status: json.status || d.status, receipt_id: json.receipt_id || d.receipt_id };
  } catch { return d; }
}

module.exports = async function handler(req, res) {
  try {
    // GET ?ref=FG-... → status check for thank-you page
    if (req.method === 'GET') {
      const ref = String(req.query?.ref || '').trim().slice(0, 30);
      if (!ref) return res.status(400).json({ error: 'Missing ref.' });
      const row = await getDonation(ref);
      if (!row) return res.status(404).json({ error: 'Not found.' });
      const synced = await syncStatus(row);
      return res.status(200).json({ seva: synced.seva, amount: synced.amount, reference: synced.reference, status: synced.status || 'created', receipt_id: synced.receipt_id || null });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });

    const body = req.body && typeof req.body === 'object' ? req.body : {};

    // Honeypot
    if (clean(body.website, 200)) return res.status(200).json({ ok: true });

    const name  = clean(body.name, 120);
    const phone = clean(body.phone, 20);
    const email = clean(body.email, 200).toLowerCase();

    if (name.length < 3)              return res.status(400).json({ error: 'Please enter your full name.' });
    if (hasLink(name))                return res.status(400).json({ error: 'Please check your name.' });
    if (!isMobile(phone) || !validIN(phone)) return res.status(400).json({ error: 'Please enter a valid Indian mobile number.' });
    if (email && !isEmail(email))     return res.status(400).json({ error: 'Please check your email.' });

    const seva = Object.prototype.hasOwnProperty.call(SEVAS, body.seva) ? SEVAS[body.seva] : null;
    if (!seva) return res.status(400).json({ error: 'Please choose a seva.' });

    const amount = seva.price !== null ? seva.price : Math.round(Number(body.amount));
    if (!Number.isFinite(amount) || amount < 100 || amount > 10000000)
      return res.status(400).json({ error: 'Please enter a valid amount (minimum ₹100).' });

    const mobile = phone.replace(/\D/g, '').slice(-10);
    if ((await recentAttempts(mobile)) >= MAX_ATTEMPTS_PER_HOUR)
      return res.status(429).json({ error: 'Too many attempts. Please try again in an hour.' });

    const reference = `FG-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    const row = { festival: FESTIVAL, seva: seva.title, scheme_id: SCHEME, name, phone: mobile, email: email || null, amount, reference, status: 'created' };
    await insert(row).catch((err) => console.error('DB insert:', err.message));

    let checkout = null;
    if (process.env.KCM_PAYMENT_GATEWAY_SECRET) {
      try {
        checkout = await startPayment(row, seva);
      } catch (err) {
        console.error(`FG gateway ${reference}:`, err.message);
        await updateDonation(reference, { failure_reason: String(err.message).slice(0, 300) }).catch(() => {});
      }
    }

    return res.status(200).json({ ok: true, reference, amount, seva: seva.title, checkout });
  } catch (err) {
    console.error('HHBVSM handler error:', err.message);
    return res.status(500).json({ error: 'Sorry, something went wrong. Please try again or WhatsApp us.' });
  }
};
