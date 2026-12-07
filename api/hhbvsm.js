// Festival of Gratitude — 69th Appearance Day of HHBVSM.
// Same payment logic as the Srila Prabhupada donations (api/prabhupada.js): the same gateway calls,
// fixed-or-open-amount handling, price check, and status synced from the gateway (the only source of
// truth). Every seva uses scheme 2-43. Saved in Neon (festival_gratitude_donations).
// POST saves the pledge and opens checkout; GET ?ref=FG-… or ?session=kpg_… is the public status for
// the thank-you page.
const crypto = require('crypto');
const { neon } = require('@neondatabase/serverless');

const FESTIVAL = 'Festival of Gratitude — 69th Appearance Day of HHBVSM';
const SCHEME = '2-43';
const TABLE = 'festival_gratitude_donations';
const REF = /^FG-[A-F0-9]{10}$/;
const SESSION = /^kpg_[A-Za-z0-9_-]{16,}$/;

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
  'books-1000': { title: 'Book Distribution', price: 1000 },
  'books-2000': { title: 'Book Distribution', price: 2000 },
  'books-3000': { title: 'Book Distribution', price: 3000 },
  'books-4000': { title: 'Book Distribution', price: 4000 },
  'books-5000': { title: 'Book Distribution', price: 5000 },
  'maharaj-care-1000': { title: 'Maharaj Care', price: 1000 },
  'maharaj-care-2000': { title: 'Maharaj Care', price: 2000 },
  'maharaj-care-3000': { title: 'Maharaj Care', price: 3000 },
  'maharaj-care-4000': { title: 'Maharaj Care', price: 4000 },
  'maharaj-care-5000': { title: 'Maharaj Care', price: 5000 },
  custom: { title: 'Custom Donation', price: null },
};

const MAX_ATTEMPTS_PER_HOUR = 10; // each attempt creates a real order at the gateway
const GATEWAY_URL = (process.env.KCM_PAYMENT_GATEWAY_URL || 'https://iskconcoimbatore.com/api/kcm-payment-gateway').replace(/\/$/, '');
const siteUrl = () => (process.env.SITE_URL || 'https://events.iskconcoimbatore.com').replace(/\/$/, '');

const sql = process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null;
// Locally, with no database, rows live in memory so the flow can still be tried
const memory = [];

// Creates the table, or adds the payment columns, the first time it is needed
// (Neon runs one statement per request, so these go separately.)
let ready = null;
const ensureTable = () => ready || (ready = (async () => {
  await sql.query(`create table if not exists ${TABLE} (
     id bigint generated always as identity primary key,
     festival text not null, seva text not null, scheme_id text, name text not null, phone text not null,
     email text, amount integer not null, reference text not null unique, status text not null default 'created',
     created_at timestamptz not null default now())`);
  await sql.query(`alter table ${TABLE} add column if not exists session_id text, add column if not exists contact_id text,
     add column if not exists receipt_id text, add column if not exists payment_id text,
     add column if not exists paid_at timestamptz, add column if not exists failure_reason text`);
})().catch((err) => { ready = null; throw err; }));

async function insert(row) {
  if (!sql) { memory.unshift({ ...row, created_at: new Date().toISOString() }); return; }
  await ensureTable();
  await sql.query(
    `insert into ${TABLE} (festival, seva, scheme_id, name, phone, email, amount, reference, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [row.festival, row.seva, row.scheme_id, row.name, row.phone, row.email, row.amount, row.reference, row.status],
  );
}

const COLUMNS = ['session_id', 'contact_id', 'status', 'receipt_id', 'payment_id', 'paid_at', 'failure_reason'];
async function updateDonation(reference, fields) {
  const keys = Object.keys(fields).filter((k) => COLUMNS.includes(k));
  if (!keys.length) return;
  if (!sql) { Object.assign(memory.find((d) => d.reference === reference) || {}, fields); return; }
  await ensureTable();
  await sql.query(
    `update ${TABLE} set ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} where reference = $${keys.length + 1}`,
    [...keys.map((k) => fields[k]), reference],
  );
}

async function findDonation(value, column = 'reference') {
  const col = column === 'session_id' ? 'session_id' : 'reference';
  if (!sql) return memory.find((d) => d[col] === value) || null;
  await ensureTable();
  const rows = await sql.query(`select * from ${TABLE} where ${col} = $1 limit 1`, [value]);
  return rows[0] || null;
}

async function recentAttempts(phone) {
  const since = new Date(Date.now() - 3600000).toISOString();
  if (!sql) return memory.filter((d) => d.phone === phone && d.created_at >= since).length;
  await ensureTable();
  const rows = await sql.query(`select count(*)::int as n from ${TABLE} where phone = $1 and created_at >= $2`, [phone, since]);
  return rows[0].n;
}

/** One call to the KCM gateway. The secret never leaves this server. */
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
  try {
    res = await send();
  } catch {
    res = await send(); // after a network failure the gateway asks for the same key and body again
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) throw new Error(`${res.status} ${json.error || 'gateway_error'}: ${json.message || ''}`);
  return json;
}

/** The contact whose name best matches what the donor typed, else the first (a family may share a mobile). */
function pickContact(contacts, name) {
  const n = name.trim().toLowerCase();
  const full = (c) => `${c.first_Name} ${c.last_Name || ''}`.trim().toLowerCase();
  return contacts.find((c) => full(c) === n)
    || contacts.find((c) => c.first_Name.trim().toLowerCase() === n.split(/\s+/)[0])
    || contacts[0];
}

/** Opens a checkout session for a saved donation. Returns what the browser needs to pay. */
async function startPayment(row, seva) {
  const mobileNo = row.phone.replace(/\D/g, '').slice(-10);
  const { contacts } = await gateway('POST', '/contacts/resolve', { mobileNo, first_Name: row.name, email: row.email || '' }, `fg-contact-${row.reference}`);
  const contact = pickContact(contacts, row.name);
  const open = { scheme_id: SCHEME, quantity: 1, amount_rupees: row.amount };
  const fixed = { scheme_id: SCHEME, quantity: 1 };
  const request = (item, key) => gateway('POST', '/checkout/sessions', {
    contact_id: contact.contact_id,
    mobileNo,
    first_Name: row.name,
    email: row.email || '',
    // Exactly the thank-you address, with nothing added: the gateway only accepts addresses ISKCON IT
    // has approved, character for character. The page finds the donation itself.
    return_url: process.env.HHBVSM_RETURN_URL || `${siteUrl()}/hhbvsm/thankyou`,
    items: [item],
    remarks: `${row.reference} | Festival of Gratitude | ${seva.title}`,
  }, key);
  // The gateway's catalog decides whether a scheme takes an amount. If our guess is wrong, it says
  // so without creating anything, and we ask once more the other way (the price check below still applies).
  let session;
  try {
    session = await request(open, `fg-checkout-${row.reference}`);
  } catch (err) {
    if (/amount_rupees.*(forbidden|not allowed|must not)/i.test(err.message)) session = await request(fixed, `fg-checkout-${row.reference}-fixed`);
    else throw err;
  }
  const charged = Math.round(session.order.amount / 100);
  await updateDonation(row.reference, { session_id: session.session_id, contact_id: contact.contact_id }).catch((err) => console.error('FG save session:', err.message));
  if (charged !== row.amount) throw new Error(`price mismatch: form ${row.amount}, gateway ${charged}`);
  return session.checkout;
}

/** Names already on the temple's records for this mobile, so the donor need not type theirs. */
async function lookupNames(mobile) {
  const mobileNo = mobile.replace(/\D/g, '').slice(-10);
  const day = new Date().toISOString().slice(0, 10);
  try {
    const res = await gateway('POST', '/contacts/resolve', { mobileNo }, `fglookup-${mobileNo}-${day}`);
    const names = (res.contacts || []).map((c) => `${c.first_Name || ''} ${c.last_Name || ''}`.replace(/\s+/g, ' ').trim()).filter(Boolean);
    return [...new Set(names)].slice(0, 6);
  } catch (err) {
    if (/contact_name_required|422/.test(err.message)) return [];
    throw err;
  }
}

/** Asks the gateway about a donation still awaiting payment, and saves what it says. */
async function syncDonation(row) {
  if (row.status !== 'created' || !row.session_id || !process.env.KCM_PAYMENT_GATEWAY_SECRET) return row;
  try {
    const s = await gateway('GET', `/checkout/sessions/${encodeURIComponent(row.session_id)}`);
    const status = s.status === 'paid' && !s.receipt_id ? 'created' : s.status; // paid only once the receipt exists
    if (status === row.status && !s.payment_id) return row;
    const fields = { status, receipt_id: s.receipt_id || null, payment_id: s.payment_id || null, paid_at: s.paid_at || null, failure_reason: s.failure_reason || null };
    await updateDonation(row.reference, fields);
    return { ...row, ...fields };
  } catch (err) {
    console.error(`Gateway status check for ${row.reference} failed:`, err.message);
    return row;
  }
}

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const isMobile = (v) => /^[0-9+\-\s]{10,15}$/.test(v);
const isEmail = (v) => /^\S+@\S+\.\S+$/.test(v);
const hasLink = (v) => /(https?:\/\/|www\.|\.(com|net|org|ru|xyz|top|info)\b)/i.test(v);
const validIndian = (p) => /^[6-9]\d{9}$/.test(p.replace(/\D/g, '').slice(-10));

module.exports = async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const ref = String((req.query && req.query.ref) || '').trim();
      const session = String((req.query && req.query.session) || '').trim();
      const found = REF.test(ref) ? await findDonation(ref)
        : SESSION.test(session) ? await findDonation(session, 'session_id') : null;
      if (!found) return res.status(404).json({ error: 'We could not find this seva.' });
      const row = await syncDonation(found);
      // Only what the thank-you page shows, never the donor's contact details
      return res.status(200).json({ reference: row.reference, status: row.status || 'created', amount: row.amount, seva: row.seva, receipt_id: row.receipt_id || null, online: Boolean(row.session_id) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (clean(body.website, 200)) return res.status(200).json({ ok: true }); // bots fill the hidden field

    // Contact name lookup — pre-fills donor name on the donate form
    if (body.kind === 'lookup') {
      const phone = clean(body.phone, 20);
      if (!/^[6-9]\d{9}$/.test(phone.replace(/\D/g, '').slice(-10))) return res.status(400).json({ error: 'Invalid phone.' });
      if (!process.env.KCM_PAYMENT_GATEWAY_SECRET) return res.status(200).json({ names: [] });
      try {
        return res.status(200).json({ names: await lookupNames(phone) });
      } catch (err) {
        console.error('FG name lookup failed:', err.message);
        return res.status(200).json({ names: [] });
      }
    }

    const name = clean(body.name, 120);
    const phone = clean(body.phone, 20);
    const email = clean(body.email, 200).toLowerCase();
    if (name.length < 3) return res.status(400).json({ error: 'Please enter your full name, as it will appear on your receipt.' });
    if (hasLink(name)) return res.status(400).json({ error: 'Please check your name.' });
    if (!isMobile(phone) || !validIndian(phone)) return res.status(400).json({ error: 'Please enter a valid Indian mobile number.' });
    if (email && !isEmail(email)) return res.status(400).json({ error: 'Please check your email.' });

    const seva = Object.prototype.hasOwnProperty.call(SEVAS, body.seva) ? SEVAS[body.seva] : null;
    if (!seva) return res.status(400).json({ error: 'Please choose a seva.' });
    // Fixed amounts ignore whatever the browser sends
    const amount = seva.price !== null ? seva.price : Math.round(Number(body.amount));
    if (!Number.isFinite(amount) || amount < 100 || amount > 10000000) return res.status(400).json({ error: 'Please enter a valid amount (minimum ₹100).' });

    const mobile = phone.replace(/\D/g, '').slice(-10);
    if ((await recentAttempts(mobile).catch(() => 0)) >= MAX_ATTEMPTS_PER_HOUR) {
      return res.status(429).json({ error: 'Too many attempts from this number. Please try again in an hour.' });
    }

    const reference = `FG-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    const row = { festival: FESTIVAL, seva: seva.title, scheme_id: SCHEME, name, phone: mobile, email: email || null, amount, reference, status: 'created' };
    await insert(row).catch((err) => console.error(`FG ${reference} could not be saved:`, err.message));

    // The pledge is saved either way, so a gateway problem never loses a donor
    let checkout = null;
    if (process.env.KCM_PAYMENT_GATEWAY_SECRET) {
      try {
        checkout = await startPayment(row, seva);
      } catch (err) {
        console.error(`FG gateway ${reference} could not start payment:`, err.message);
        await updateDonation(reference, { failure_reason: String(err.message).slice(0, 300) }).catch(() => {});
      }
    }
    return res.status(200).json({ ok: true, reference, amount, seva: seva.title, checkout });
  } catch (err) {
    console.error('HHBVSM handler error:', err.message);
    return res.status(500).json({ error: 'Sorry, something went wrong. Please try again or WhatsApp us.' });
  }
};
