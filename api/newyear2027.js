// Welcome 2027 with Krishna — New Year Celebration registrations.
// Same payment pattern as api/hhbvsm.js: fixed-price tickets, KCM gateway, Neon DB.
// POST saves the registration and opens checkout; GET ?ref=NY-… or ?session=kpg_… is the status page.
const crypto = require('crypto');
const { neon } = require('@neondatabase/serverless');
const { sendTicket } = require('../lib/ny27-whatsapp');
const R = require('../lib/ny27-repeat');

const FESTIVAL = 'Welcome 2027 with Krishna — New Year Celebration';
const TABLE = 'newyear2027_registrations';
const REF = /^NY-[A-F0-9]{10}$/;
const SESSION = /^kpg_[A-Za-z0-9_-]{16,}$/;

// KCM schemes: 2-54 Standard (₹599) | 2-55 Special (₹799, was Premium ₹1,499) | 2-56 Elite (₹2,499, closed) | 2-53 Event-Only (₹199)
// Event-Only is a reserve option: set open: true to start selling it (and show it on both pages).
const TICKETS = {
  nyd: { title: 'Welcome 2027 — Standard Seating', scheme_id: '2-54', price: 599,  open: true },
  nyp: { title: 'Welcome 2027 — Special Seating',  scheme_id: '2-55', price: 799,  open: true },
  nye: { title: 'Welcome 2027 — Elite Seating',    scheme_id: '2-56', price: 2499, open: false },
  nyc: { title: 'Welcome 2027 — Event Entry Pass', scheme_id: '2-53', price: R.EVENT_PRICE,  open: false }, // opens by itself, see eventOnlyNow()
};

const MAX_ATTEMPTS_PER_HOUR = 20;
const GATEWAY_URL = (process.env.KCM_PAYMENT_GATEWAY_URL || 'https://iskconcoimbatore.com/api/kcm-payment-gateway').replace(/\/$/, '');
const siteUrl = () => (process.env.SITE_URL || 'https://events.iskconcoimbatore.com').replace(/\/$/, '');

const getSql = () => process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null;
const sql = getSql();
const memory = [];

let ready = null;
const ensureTable = () => ready || (ready = (async () => {
  await sql.query(`create table if not exists ${TABLE} (
     id bigint generated always as identity primary key,
     festival text not null, ticket text not null, scheme_id text, name text not null, phone text not null,
     email text, amount integer not null, reference text not null unique, status text not null default 'created',
     created_at timestamptz not null default now())`);
  await sql.query(`alter table ${TABLE} add column if not exists session_id text, add column if not exists contact_id text,
     add column if not exists receipt_id text, add column if not exists payment_id text,
     add column if not exists paid_at timestamptz, add column if not exists failure_reason text,
     add column if not exists seats integer not null default 1, add column if not exists participants text`);
  await sql.query(`alter table ${TABLE} add column if not exists utm_source text, add column if not exists utm_medium text,
     add column if not exists utm_campaign text, add column if not exists utm_term text, add column if not exists utm_content text`);
  await sql.query(`alter table ${TABLE} add column if not exists page_source text`);
  await sql.query(`alter table ${TABLE} add column if not exists entitled integer`);
})().catch((err) => { ready = null; throw err; }));

/**
 * Reserved (complimentary) seats for a donor mobile number.
 * Source: table ny27_donor_seats (phone, seats). Until the donation database is connected the table is filled by hand or by import;
 * locally (no database) a few test numbers are built in. Returns null when the number has no reserved seats.
 */
const TEST_DONOR_SEATS = { '9876500001': 1, '9876500002': 2, '9876500003': 3, '9876500005': 5 };
let donorTableReady = null;
/**
 * Optional live eligibility service (spreadsheet API). Set DONOR_API_URL (the execute URL, without the mobile) and DONOR_API_TOKEN in the
 * hosting environment, never in code. It must return {outputs:[{name:'count', value:N}]} for ?mobile=NNNNNNNNNN.
 * Safety: a control call with a number nobody has is made first. If the service returns seats for that too, it is not really looking
 * numbers up, so it is ignored (we fall back to the ny27_donor_seats table) instead of handing out seats to everyone.
 */
const MAX_DONOR_SEATS = 5;
// The donor page closes by itself at 1,000 participants. Set to true to close it before that.
const DONOR_CLOSED = false;
const apiCache = new Map();
let apiTrusted = { ok: null, at: 0 };
async function callDonorApi(mobile) {
  const url = process.env.DONOR_API_URL, token = process.env.DONOR_API_TOKEN;
  const r = await fetch(`${url}${url.includes('?') ? '&' : '?'}mobile=${encodeURIComponent(mobile)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`eligibility API ${r.status}`);
  const d = await r.json();
  // Stick to the service's own answer: the output named count (or g3, its current name). If it ever returns something else, trust nothing.
  const outs = d.outputs || [];
  const out = outs.find((o) => /^(count|g3)$/i.test(String(o.name))) || (outs.length === 1 ? outs[0] : null);
  const n = Math.floor(Number(out && out.value));
  if (!Number.isFinite(n) || n < 0) throw new Error('eligibility API returned no count');
  return Math.min(MAX_DONOR_SEATS, n);
}
async function donorSeatsFromApi(mobile, fresh) {
  if (!process.env.DONOR_API_URL || !process.env.DONOR_API_TOKEN) return undefined;
  const hit = apiCache.get(mobile);
  if (!fresh && hit && Date.now() - hit.at < 60 * 1000) return hit.n;
  if (apiTrusted.ok === null || Date.now() - apiTrusted.at > 10 * 60 * 1000) {
    const control = await callDonorApi('0000000000');
    apiTrusted = { ok: control === 0, at: Date.now() };
    if (!apiTrusted.ok) console.error('NY27 eligibility API returned seats for a control number, so it is being ignored.');
  }
  if (!apiTrusted.ok) return undefined;
  const n = await callDonorApi(mobile);
  apiCache.set(mobile, { n, at: Date.now() });
  return n;
}
async function donorSeats(mobile, fresh) {
  try {
    const fromApi = await donorSeatsFromApi(mobile, fresh);
    if (fromApi !== undefined && fromApi > 0) return fromApi;
  } catch (err) { console.error('NY27 eligibility API failed:', err.message); }
  if (!sql) return TEST_DONOR_SEATS[mobile] || null;
  await ensureTable();
  donorTableReady = donorTableReady || sql.query('create table if not exists ny27_donor_seats (phone text primary key, seats integer not null check (seats between 1 and 20), updated_at timestamptz not null default now())').catch((e) => { donorTableReady = null; throw e; });
  await donorTableReady;
  const r = await sql.query('select seats from ny27_donor_seats where phone = $1', [mobile]);
  return r[0] ? Number(r[0].seats) : null;
}
/** Seats this mobile has already confirmed from its reserved seats. */
async function claimedSeats(mobile) {
  if (!sql) return memory.filter((d) => d.phone === mobile && d.status === 'free').reduce((a, d) => a + (d.seats || 1), 0);
  await ensureTable();
  const r = await sql.query(`select coalesce(sum(seats), 0)::int as n from ${TABLE} where phone = $1 and status = 'free'`, [mobile]);
  return (r[0] && r[0].n) || 0;
}

/** Everyone booked: paid (online and manual) plus donor passes, the same as "Participants" on the dashboard. */
async function bookedSeats() {
  if (!sql) return memory.filter((d) => d.status === 'paid' || d.status === 'free').reduce((a, d) => a + (d.seats || 1), 0);
  await ensureTable();
  return R.participants(sql);
}
/** From 1,000 participants the only ticket is Event Only (without dinner): Standard and Special are closed. */
const eventOnlyNow = async () => (await bookedSeats()) >= R.EVENT_OPENS_AT;
const EVENT_ONLY_MESSAGE = `Only the Event Only ticket (₹${R.EVENT_PRICE}, without dinner) is available now. Please close this page and open it again.`;

async function insert(row) {
  if (!sql) { memory.unshift({ ...row, created_at: new Date().toISOString() }); return; }
  await ensureTable();
  await sql.query(
    `insert into ${TABLE} (festival, ticket, scheme_id, name, phone, email, amount, seats, participants, reference, status,
       utm_source, utm_medium, utm_campaign, utm_term, utm_content, page_source, entitled)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
    [row.festival, row.ticket, row.scheme_id, row.name, row.phone, row.email, row.amount, row.seats, row.participants, row.reference, row.status,
     row.utm_source || null, row.utm_medium || null, row.utm_campaign || null, row.utm_term || null, row.utm_content || null, row.page_source || null, row.entitled == null ? null : row.entitled],
  );
}

const COLUMNS = ['session_id', 'contact_id', 'status', 'receipt_id', 'payment_id', 'paid_at', 'failure_reason'];
async function updateRow(reference, fields) {
  const keys = Object.keys(fields).filter((k) => COLUMNS.includes(k));
  if (!keys.length) return;
  if (!sql) { Object.assign(memory.find((d) => d.reference === reference) || {}, fields); return; }
  await ensureTable();
  await sql.query(
    `update ${TABLE} set ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} where reference = $${keys.length + 1}`,
    [...keys.map((k) => fields[k]), reference],
  );
}

async function findRow(value, column = 'reference') {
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
  // Gateway rule: on a timeout or a 502 (contact or Razorpay briefly down), retry once with the SAME key and body
  let res;
  try { res = await send(); } catch { res = await send(); }
  if (res.status === 502) { await new Promise((r) => setTimeout(r, 800)); res = await send(); }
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

const maskEmail = (e) => { const [u, d] = e.split('@'); return `${u.slice(0, u.length > 3 ? 2 : 1)}•••@${d}`; };
const contactEmail = (c) => String(c.email || c.emailId || c.email_id || c.Email || '').trim().toLowerCase();

/** Emails from this number's earlier bookings, newest first, keyed by lower-case name. */
async function savedEmails(mobile) {
  let rows;
  if (!sql) rows = memory.filter((r) => r.phone === mobile && r.email);
  else {
    await ensureTable();
    rows = await sql.query(`select name, email from ${TABLE} where phone = $1 and email is not null and email <> '' order by created_at desc limit 20`, [mobile]);
  }
  const out = {};
  rows.forEach((r) => {
    const key = String(r.name || '').trim().toLowerCase();
    if (key && !out[key]) out[key] = { name: String(r.name).trim(), email: String(r.email).toLowerCase() };
  });
  return out;
}

/** People known for a mobile number: names from KCM, emails from KCM or from earlier bookings. Server-side only. */
async function lookupPeople(mobile) {
  const mobileNo = mobile.replace(/\D/g, '').slice(-10);
  const people = [];
  if (process.env.KCM_PAYMENT_GATEWAY_SECRET) {
    const day = new Date().toISOString().slice(0, 10);
    try {
      const res = await gateway('POST', '/contacts/resolve', { mobileNo }, `ny27lookup-${mobileNo}-${day}`);
      (res.contacts || []).forEach((c) => {
        const name = `${c.first_Name || ''} ${c.last_Name || ''}`.replace(/\s+/g, ' ').trim();
        if (name) people.push({ name, email: isEmail(contactEmail(c)) ? contactEmail(c) : '' });
      });
    } catch (err) {
      if (!/contact_name_required|422/.test(err.message)) console.error('NY27 KCM lookup failed:', err.message);
    }
  }
  const saved = await savedEmails(mobileNo).catch((err) => { console.error('NY27 saved email lookup failed:', err.message); return {}; });
  if (!people.length) Object.values(saved).forEach((p) => people.push({ name: p.name, email: p.email }));
  const seen = new Set();
  return people.filter((p) => { const k = p.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
    .map((p) => ({ name: p.name, email: p.email || (saved[p.name.toLowerCase()] || {}).email || '' }))
    .slice(0, 6);
}

/**
 * Opens a checkout session. Same logic as api/hhbvsm.js: contact first, exact approved return address,
 * fixed-or-open-amount handling, and a price check so nobody is charged anything but the shown total.
 * The schemes are fixed-price on the gateway, so they go without an amount first; if the gateway's
 * price differs from the page's, nothing is charged (price mismatch).
 */
async function startPayment(row, ticket) {
  const mobileNo = row.phone.replace(/\D/g, '').slice(-10);
  const { contacts } = await gateway('POST', '/contacts/resolve', { mobileNo, first_Name: row.name, email: row.email || '' }, `ny27-contact-${row.reference}`);
  if (!contacts || !contacts.length) throw new Error('contact_not_resolved');
  const contact = pickContact(contacts, row.name);
  const qty = row.seats || 1;
  const fixed = { scheme_id: ticket.scheme_id, quantity: qty };
  const open = { scheme_id: ticket.scheme_id, quantity: qty, amount_rupees: ticket.price };
  const request = (item, key) => gateway('POST', '/checkout/sessions', {
    contact_id: contact.contact_id,
    mobileNo,
    first_Name: row.name,
    email: row.email || '',
    // Exactly the thank-you address, with nothing added: the gateway only accepts addresses ISKCON IT
    // has approved, character for character. The page finds the registration itself.
    return_url: process.env.NY2027_RETURN_URL || `${siteUrl()}/newyear2027/thankyou`,
    items: [item],
    remarks: `${row.reference} | Welcome 2027 with Krishna | ${ticket.title} x ${qty}`,
  }, key);
  // If the gateway says the scheme is the other kind, it creates nothing, and we ask once more that way
  let session;
  try {
    session = await request(fixed, `ny27-checkout-${row.reference}`);
  } catch (err) {
    if (/amount_rupees is required/i.test(err.message)) session = await request(open, `ny27-checkout-${row.reference}-open`);
    else throw err;
  }
  const charged = Math.round(session.order.amount / 100);
  await updateRow(row.reference, { session_id: session.session_id, contact_id: contact.contact_id }).catch((e) => console.error('NY27 save session:', e.message));
  if (charged !== row.amount) throw new Error(`price mismatch: form ${row.amount}, gateway ${charged}`);
  return session.checkout;
}

/** Asks the gateway about a registration still awaiting payment, and saves what it says. */
async function syncRow(row) {
  if (row.status !== 'created' || !row.session_id || !process.env.KCM_PAYMENT_GATEWAY_SECRET) return row;
  try {
    const s = await gateway('GET', `/checkout/sessions/${encodeURIComponent(row.session_id)}`);
    const status = s.status === 'paid' && !s.receipt_id ? 'created' : s.status; // paid only once the receipt exists
    if (status === row.status && !s.payment_id) return row;
    const fields = { status, receipt_id: s.receipt_id || null, payment_id: s.payment_id || null, paid_at: s.paid_at || null, failure_reason: s.failure_reason || null };
    await updateRow(row.reference, fields);
    return { ...row, ...fields };
  } catch (err) {
    console.error(`NY27 status check for ${row.reference} failed:`, err.message);
    return row;
  }
}

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const isMobile = (v) => /^[0-9+\-\s]{10,15}$/.test(v);
const isEmail  = (v) => /^\S+@\S+\.\S+$/.test(v);
const hasLink  = (v) => /(https?:\/\/|www\.|\.(com|net|org|ru|xyz|top|info)\b)/i.test(v);
const validIndian = (p) => /^[6-9]\d{9}$/.test(p.replace(/\D/g, '').slice(-10));

module.exports = async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const q = req.query || {};
      // Read by every booking page before it draws: is Event Only the only ticket now?
      if (q.state !== undefined) {
        let on = false;
        try { on = await eventOnlyNow(); } catch (err) { console.error('NY27 ticket state failed:', err.message); }
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=30'); // no stale copy: the switch must show at once
        return res.status(200).send(`window.NY27_EVENT_ONLY=${on && !R.BOOKINGS_CLOSED};window.NY27_CLOSED=${R.BOOKINGS_CLOSED};`);
      }
      // Public seat counter for the landing page: only a total, no personal data
      if (q.seats !== undefined) {
        let booked = 0;
        if (sql) {
          await ensureTable();
          const r = await sql.query(`select coalesce(sum(seats), 0)::int as n from ${TABLE} where status = 'paid'`);
          booked = (r[0] && r[0].n) || 0;
        } else {
          booked = memory.filter((d) => d.status === 'paid').reduce((a, d) => a + (d.seats || 1), 0);
        }
        res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120');
        return res.status(200).json({ booked });
      }
      const ref = String(q.ref || '').trim();
      const session = String(q.session || '').trim();
      const found = REF.test(ref) ? await findRow(ref)
        : SESSION.test(session) ? await findRow(session, 'session_id') : null;
      if (!found) return res.status(404).json({ error: 'Registration not found.' });
      const row = await syncRow(found);
      if (row.status === 'paid' || row.status === 'free') await sendTicket(row.reference, req); // sends once
      return res.status(200).json({ reference: row.reference, status: row.status || 'created', amount: row.amount, seats: row.seats || 1, seva: row.ticket, receipt_id: row.receipt_id || null, online: Boolean(row.session_id), failure_reason: row.failure_reason || null });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (clean(body.website, 200)) return res.status(200).json({ ok: true });

    // Name lookup for pre-filling the form
    if (body.kind === 'lookup') {
      const phone = clean(body.phone, 20);
      if (!/^[6-9]\d{9}$/.test(phone.replace(/\D/g, '').slice(-10))) return res.status(400).json({ error: 'Invalid phone.' });
      try {
        const people = await lookupPeople(phone);
        // Emails go out masked: anyone can type a number, so the full address never leaves the server
        return res.status(200).json({ names: people.map((p) => p.name), emails: people.map((p) => (p.email ? maskEmail(p.email) : '')) });
      } catch (err) {
        console.error('NY27 name lookup failed:', err.message);
        return res.status(200).json({ names: [], emails: [] });
      }
    }

    // How many seats are reserved for this mobile, and how many are still to confirm. Shows seat counts only, never donation details.
    if (body.kind === 'entitlement') {
      const mobile = clean(body.phone, 20).replace(/\D/g, '').slice(-10);
      if (!/^[6-9]\d{9}$/.test(mobile)) return res.status(400).json({ error: 'Invalid phone.' });
      if ((await recentAttempts(mobile).catch(() => 0)) >= MAX_ATTEMPTS_PER_HOUR) return res.status(429).json({ error: 'Too many attempts. Please try again in an hour.' });
      try {
        const total = await donorSeats(mobile);
        if (!total) return res.status(200).json({ found: false, seats: 0, claimed: 0, remaining: 0 });
        const claimed = await claimedSeats(mobile);
        return res.status(200).json({ found: true, seats: total, claimed, remaining: Math.max(0, total - claimed) });
      } catch (err) {
        console.error('NY27 entitlement lookup failed:', err.message);
        return res.status(500).json({ error: 'Sorry, we could not check your seats right now. Please try again or WhatsApp us.' });
      }
    }

    // Page diagnostics: the browser reports why a payment could not start or failed. Saved on the booking so the admin "Reason" column shows it.
    if (body.kind === 'paylog') {
      const ref = clean(body.ref, 40), stage = clean(body.stage, 40), msg = clean(body.msg, 160), ua = clean(body.ua, 160), m4 = clean(body.mobile4, 4).replace(/\D/g, '');
      const text = `Page: ${stage}${msg ? ' - ' + msg : ''} | ${ua}`.slice(0, 280);
      console.error(`NY27 pay issue [${stage}] ref=${ref || '-'} mobile=...${m4} ${msg} | ${ua}`);
      try {
        const found = REF.test(ref) ? await findRow(ref) : null;
        if (found && found.status === 'created') {
          const old = String(found.failure_reason || '');
          if (!old.includes('Page: ' + stage)) await updateRow(ref, { failure_reason: ((old ? old + ' || ' : '') + text).slice(0, 400) });
        }
      } catch (err) { console.error('NY27 pay issue not saved:', err.message); }
      return res.status(200).json({ ok: true });
    }

    // Booking from the website is closed: no payments and no free donor seats, also from pages already open.
    if (R.BOOKINGS_CLOSED) return res.status(403).json({ error: R.CLOSED_PUBLIC });

    const name  = clean(body.name, 120);
    const phone = clean(body.phone, 20);
    let email = clean(body.email, 200).toLowerCase();
    // "Use my saved email": look it up again here rather than trusting the browser
    if (!email && body.useSavedEmail === true && validIndian(phone)) {
      const people = await lookupPeople(phone).catch(() => []);
      const match = people.find((p) => p.name.toLowerCase() === name.toLowerCase()) || (people.length === 1 ? people[0] : null);
      email = (match && match.email) || '';
    }
    // The gateway needs at least 3 characters for the name on the receipt
    if (name.replace(/\s+/g, ' ').length < 3) return res.status(400).json({ error: 'Please enter your full name (at least 3 letters).' });
    if (hasLink(name))               return res.status(400).json({ error: 'Please check your name.' });
    if (!isMobile(phone) || !validIndian(phone)) return res.status(400).json({ error: 'Please enter a valid Indian mobile number.' });
    // Email is required on every New Year page: the payment page asks for it again if it is missing
    if (!email)                      return res.status(400).json({ error: 'Please enter your email address.' });
    if (!isEmail(email))             return res.status(400).json({ error: 'Please check your email.' });

    // Confirm some or all of the seats reserved for this donor mobile (no payment). Extra seats are booked and paid separately.
    // From 1,000 participants the donor page takes no free seats and no bookings, including from pages already open.
    if ((body.kind === 'claim' || String(body.pageSource) === 'donor') && (DONOR_CLOSED || await eventOnlyNow())) {
      return res.status(403).json({ error: 'Registration is now closed.' });
    }

    if (body.kind === 'claim') {
      const mobile = phone.replace(/\D/g, '').slice(-10);
      if ((await recentAttempts(mobile).catch(() => 0)) >= MAX_ATTEMPTS_PER_HOUR) {
        return res.status(429).json({ error: 'Too many attempts from this number. Please try again in an hour.' });
      }
      let total, claimed;
      try { total = await donorSeats(mobile, true); claimed = await claimedSeats(mobile); } catch (err) {
        console.error('NY27 seat check failed:', err.message);
        return res.status(500).json({ error: 'Sorry, something went wrong. Please try again or WhatsApp us.' });
      }
      if (!total) return res.status(403).json({ error: 'No entitled seats were found for this mobile number.' });
      const remaining = Math.max(0, total - claimed);
      const want = Math.floor(Number(body.seats) || 0);
      if (want < 1) return res.status(400).json({ error: 'Please choose how many seats to confirm.' });
      if (want > remaining) return res.status(400).json({ error: remaining ? `Only ${remaining} entitled seat${remaining === 1 ? ' is' : 's are'} left for this number.` : 'All entitled seats for this number are already booked.' });
      const utmIn = body.utm && typeof body.utm === 'object' ? body.utm : {};
      const utm = {};
      for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']) utm[k] = clean(utmIn[k], 150) || null;
      const names = (Array.isArray(body.participants) ? body.participants : []).slice(0, want).map((n) => clean(n, 80)).filter((n) => n && !hasLink(n));
      const reference = `NY-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
      const row = { festival: FESTIVAL, ticket: 'Welcome 2027 — Reserved Seat', scheme_id: null, name, phone: mobile, email, amount: 0, seats: want, participants: names.length ? names.join('; ') : name, reference, status: 'free', page_source: 'donor', entitled: total, ...utm };
      try { await insert(row); } catch (err) {
        console.error(`NY27 ${reference} reserved seats could not be saved:`, err.message);
        return res.status(500).json({ error: 'Sorry, something went wrong. Please try again or WhatsApp us.' });
      }
      // Two taps at the same moment can both pass the check above. Count again after saving: if the number now has more seats
      // booked than it is entitled to, take this booking back out so the limit can never be exceeded.
      try {
        const after = await claimedSeats(mobile);
        if (after > total) {
          if (!sql) { const i = memory.findIndex((d) => d.reference === reference); if (i >= 0) memory.splice(i, 1); }
          else await sql.query(`delete from ${TABLE} where reference = $1 and status = 'free'`, [reference]);
          return res.status(409).json({ error: 'These seats were just booked from this number. Please check your seats again.' });
        }
      } catch (err) { console.error(`NY27 ${reference} seat re-check failed:`, err.message); }
      await sendTicket(reference, req);
      return res.status(200).json({ ok: true, free: true, reference, seats: want, remaining: remaining - want });
    }

    let ticketKey = String(body.ticket || '').trim().toLowerCase();
    const eventOnly = await eventOnlyNow();
    // Donor page: seat type follows eligibility. Donors (at least one reserved seat) book additional seats as Special Seating,
    // everyone else books Standard Seating. Decided here, never trusted from the browser.
    if (String(body.pageSource) === 'donor') {
      const seatsFor = await donorSeats(phone.replace(/\D/g, '').slice(-10)).catch(() => null);
      ticketKey = seatsFor ? 'nyp' : 'nyd';
    }
    // Checked here too, for a page that was opened before the switch
    if (eventOnly && ticketKey !== 'nyc') return res.status(400).json({ error: EVENT_ONLY_MESSAGE });
    const ticket = Object.prototype.hasOwnProperty.call(TICKETS, ticketKey) ? TICKETS[ticketKey] : null;
    if (!ticket) return res.status(400).json({ error: 'Please choose a pass.' });
    if (ticketKey === 'nyc' ? !eventOnly : !ticket.open) return res.status(400).json({ error: 'This pass is not open for booking. Please choose another pass.' });

    const seats = Math.min(10, Math.max(1, Math.floor(Number(body.seats) || 1)));
    // Names of everyone attending, the booker first. Kept short and free of links.
    const names = (Array.isArray(body.participants) ? body.participants : [])
      .slice(0, seats).map((n) => clean(n, 80)).filter((n) => n && !hasLink(n));
    const participants = names.length ? names.join('; ') : null;
    const amount = ticket.price * seats;

    const mobile = phone.replace(/\D/g, '').slice(-10);
    if ((await recentAttempts(mobile).catch(() => 0)) >= MAX_ATTEMPTS_PER_HOUR) {
      return res.status(429).json({ error: 'Too many attempts from this number. Please try again in an hour.' });
    }

    // Which ad brought the booker (utm_* tags remembered by the event page), for the admin report.
    const utmIn = body.utm && typeof body.utm === 'object' ? body.utm : {};
    const utm = {};
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']) utm[k] = clean(utmIn[k], 150) || null;

    // Which page the lead came from (main page, ?v=b link, tickets page, /book link, register page, or a short link such as ?wa)
    const pageSource = ['main', 'v-b', 't1', 'donor', 'special', 'tickets', 'book', 'register', 'whatsapp', 'instagram', 'facebook', 'youtube', 'sms', 'email'].includes(String(body.pageSource)) ? String(body.pageSource) : null;

    const reference = `NY-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    const row = { festival: FESTIVAL, ticket: ticket.title, scheme_id: ticket.scheme_id, name, phone: mobile, email: email || null, amount, seats, participants, reference, status: 'created', page_source: pageSource, ...utm };
    await insert(row).catch((err) => console.error(`NY27 ${reference} could not be saved:`, err.message));

    let checkout = null;
    if (process.env.KCM_PAYMENT_GATEWAY_SECRET) {
      try {
        checkout = await startPayment(row, ticket);
      } catch (err) {
        console.error(`NY27 gateway ${reference} could not start payment:`, err.message);
        await updateRow(reference, { failure_reason: String(err.message).slice(0, 300) }).catch(() => {});
      }
    }
    return res.status(200).json({ ok: true, reference, amount, seats, seva: ticket.title, checkout });
  } catch (err) {
    console.error('NY27 handler error:', err.message);
    return res.status(500).json({ error: 'Sorry, something went wrong. Please try again or WhatsApp us.' });
  }
};

module.exports.TICKETS = TICKETS; // read-only reference for the staff console (manual bookings)
// Manual donor passes follow the same seat rule as the donor page
module.exports.donorSeats = donorSeats;
module.exports.claimedSeats = claimedSeats;
