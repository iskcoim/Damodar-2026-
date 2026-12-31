// Welcome 2027 — Voucher bookings (one QR code for a whole department).
// Kept in their own table so they never count in online money, participants, leads or seat counters.
// Event volunteers get a free pass. Regular volunteers pay: that money goes into the voucher payments table, so it
// shows in Total collected and in Cash Handover. No mobile numbers are taken and nothing is sent to anyone.
// GET: the bookings the signed-in person may see. POST { action: 'create' }.
const crypto = require('crypto');
const A = require('./ny27-auth');
const D = require('./ny27-db');
const R = require('./ny27-repeat');

const TABLE = 'newyear2027_passes';
// Money paid by regular volunteers. Total collected and Cash Handover read it.
const PAY = 'newyear2027_voucher_payments';
const REF = /^NY-[A-F0-9]{10}$/;
const TYPES = {
  voucher: { perm: 'voucher_bookings', ticket: 'Voucher Pass', groupLabel: 'Department' },
};
const MAX_MEMBERS = 100;
const MAX_AMOUNT = 200000;
const VOLUNTEERS = { event: 'Event Volunteers', regular: 'Regular Volunteers' };
const clean = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const hasLink = (v) => /(https?:\/\/|www\.|\.(com|net|org|ru|xyz|top|info)\b)/i.test(v);
const isEmail = (v) => /^\S+@\S+\.\S+$/.test(v);
let ready = null;
async function ensure(sql) {
  ready = ready || sql.query(`create table if not exists ${TABLE} (
    id bigint generated always as identity primary key,
    reference text not null unique, type text not null, name text not null, phone text not null, email text,
    grp text not null, seats integer not null default 1, members text not null,
    booked_by text, booked_by_id text, created_at timestamptz not null default now(),
    checked_in_at timestamptz, checked_in_by text, checked_in_by_id text, entered_count integer)`)
    .then(() => sql.query(`create table if not exists ${PAY} (
      id bigint generated always as identity primary key,
      reference text not null, amount integer not null, mode text not null, note text,
      collected_by text not null, collected_by_id text not null, created_at timestamptz not null default now(),
      cancelled_at timestamptz, cancelled_by text)`))
    .then(() => sql.query(`alter table ${TABLE} add column if not exists volunteer text`))
    .catch((e) => { ready = null; throw e; });
  await ready;
}

const membersOf = (r) => { try { const m = JSON.parse(r.members); return Array.isArray(m) ? m : []; } catch { return []; } };

/** The same shape as a registration row, so the gate and the ticket page can treat a pass like any ticket. */
const asTicket = (r) => ({
  ...r, table: TABLE, status: r.type, ticket: `Welcome 2027 — ${TYPES[r.type].ticket}`,
  participants: membersOf(r).map((m) => m.name).join('; ') || r.name, group: r.grp, groupLabel: TYPES[r.type].groupLabel,
});

async function find(sql, reference) {
  await ensure(sql);
  const r = (await sql.query(`select * from ${TABLE} where reference = $1 limit 1`, [reference]))[0];
  return r && TYPES[r.type] ? asTicket(r) : null;
}

/** Passes already admitted, for the Entered Gate list: only the kinds this person has access to. */
async function gateRows(sql, perms) {
  const types = Object.keys(TYPES).filter((t) => perms.includes(TYPES[t].perm));
  if (!types.length) return [];
  try {
    const rows = await sql.query(`select * from ${TABLE} where checked_in_at is not null order by checked_in_at desc`);
    return rows.filter((r) => types.includes(r.type)).map(asTicket).map((r) => ({
      reference: r.reference, name: r.name, phone: r.phone, email: r.email || null, ticket: r.ticket, status: r.status, group: r.group,
      seats: r.seats, participants: r.participants, created_at: r.created_at,
      checked_in_at: r.checked_in_at, checked_in_by: r.checked_in_by, entered_count: r.entered_count,
    }));
  } catch (err) {
    if (!/does not exist|undefined_table/i.test(err.message)) console.error('ny27-passes gate:', err.message);
    return [];
  }
}

// What has been paid for each voucher booking (cancelled entries left out).
async function payments(sql) {
  const by = new Map();
  (await sql.query(`select reference, amount, mode, note from ${PAY} where cancelled_at is null order by id`)).forEach((p) => {
    const cur = by.get(p.reference) || { amount: 0 };
    by.set(p.reference, { amount: cur.amount + (Number(p.amount) || 0), mode: p.mode, note: p.note || null });
  });
  return by;
}

/** For the dashboard: bookings, people and money for each volunteer type. "other" is bookings made before the types existed. */
async function totals(sql) {
  await ensure(sql);
  const paid = await payments(sql);
  const none = () => ({ bookings: 0, people: 0, amount: 0 });
  const t = { ...none(), event: none(), regular: none(), other: none() };
  (await sql.query(`select reference, volunteer, seats from ${TABLE} where type = 'voucher'`)).forEach((r) => {
    const amount = (paid.get(r.reference) || { amount: 0 }).amount;
    [t, t[VOLUNTEERS[r.volunteer] ? r.volunteer : 'other']].forEach((x) => { x.bookings += 1; x.people += Number(r.seats) || 1; x.amount += amount; });
  });
  return t;
}

const out = (r, pay) => ({
  volunteer: r.volunteer || null, amount: pay ? pay.amount : 0, mode: pay ? pay.mode : null, txn: pay ? pay.note : null,
  reference: r.reference, type: r.type, name: r.name, phone: r.phone, email: r.email || null, group: r.grp, seats: Number(r.seats) || 1,
  members: membersOf(r).map((m) => ({ name: m.name })),
  booked_by: A.staffName(r.booked_by_id, r.booked_by), created_at: r.created_at,
  checked_in_at: r.checked_in_at || null, checked_in_by: r.checked_in_by || null, entered_count: r.entered_count || null,
});

async function create(sql, user, body, res) {
  const type = body.type === 'voucher' ? 'voucher' : null;
  if (!type) return res.status(400).json({ error: 'Unknown booking type.' });
  if (!user.perms.includes(TYPES[type].perm)) return res.status(403).json({ error: `You do not have access to ${type} bookings.` });
  if (!R.mayBook(user)) return res.status(403).json({ error: R.CLOSED_STAFF });
  const bad = (error) => res.status(400).json({ error });

  const name = clean(body.name, 80);
  if (name.length < 2 || hasLink(name)) return bad('Please enter the name of the HOD.');
  const grp = clean(body.department, 60);
  if (grp.length < 2 || hasLink(grp)) return bad('Please enter the department name.');
  // Only the number of tickets is collected. (A page opened before this change still sends a list of people: its length counts.)
  const seats = Number(body.count ?? (Array.isArray(body.members) ? body.members.length : 0));
  if (!Number.isInteger(seats) || seats < 1 || seats > MAX_MEMBERS) return bad(`Tickets must be between 1 and ${MAX_MEMBERS}.`);

  // A page opened before the types existed sends none: saved without a type, as a free pass.
  const volunteer = body.volunteer === undefined ? null : String(body.volunteer);
  if (volunteer !== null && !Object.prototype.hasOwnProperty.call(VOLUNTEERS, volunteer)) return bad('Please choose the volunteer type.');
  let pay = null;
  if (volunteer === 'regular') {
    const amount = Number(body.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_AMOUNT) return bad('Please enter the amount paid, in whole rupees.');
    if (body.mode !== 'Cash' && body.mode !== 'UPI') return bad('Please choose Cash or UPI.');
    const note = body.mode === 'UPI' ? String(body.note || '').replace(/\s+/g, '') : '';
    if (body.mode === 'UPI' && !/^(?=.*\d)[A-Za-z0-9]{8,35}$/.test(note)) return bad('Please enter the UPI transaction ID.');
    pay = { amount, mode: body.mode, note: note || null };
  }

  if (A.throttled(`passes:${user.id}`, 150, 3600000)) return res.status(429).json({ error: 'Too many bookings in a short time. Please wait a little.' });

  // The same department entered twice would give two QR codes. Ask before saving again.
  const same = await sql.query(`select reference from ${TABLE} where type = 'voucher' and lower(grp) = $1 limit 1`, [grp.toLowerCase()]);
  if (same.length && body.again !== true) {
    return res.status(409).json({ duplicate: true, error: `A voucher booking for ${grp} is already saved (${same[0].reference}).` });
  }

  const reference = `NY-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  // Payment first: if the booking then fails to save, a payment with no booking is not counted anywhere.
  if (pay) {
    await sql.query(`insert into ${PAY} (reference, amount, mode, note, collected_by, collected_by_id) values ($1, $2, $3, $4, $5, $6)`,
      [reference, pay.amount, pay.mode, pay.note, user.name, String(user.id)]);
  }
  await sql.query(
    `insert into ${TABLE} (reference, type, name, phone, grp, seats, members, booked_by, booked_by_id, volunteer)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [reference, type, name, '', grp, seats, '[]', user.name, String(user.id), volunteer]);
  console.log(`ny27-passes ${reference} ${type} ${volunteer || '-'} x${seats}${pay ? ` ${pay.mode} ${pay.amount}` : ''} by ${user.email}`);
  const row = (await sql.query(`select * from ${TABLE} where reference = $1`, [reference]))[0];
  return res.status(200).json({ ok: true, pass: out(row, pay) });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const user = await A.currentUser(req);
    if (!user) return res.status(401).json({ error: 'Please sign in.' });
    const types = Object.keys(TYPES).filter((t) => user.perms.includes(TYPES[t].perm));
    if (!types.length) return res.status(403).json({ error: 'You do not have access to voucher bookings.' });
    const sql = D.getSql();
    if (!sql) return res.status(503).json({ error: 'No database is connected here.' });
    await ensure(sql);

    if (req.method === 'GET') {
      const rows = await sql.query(`select * from ${TABLE} order by id desc limit 2000`);
      const paid = await payments(sql);
      const of = (t) => (types.includes(t) ? rows.filter((r) => r.type === t).map((r) => out(r, paid.get(r.reference))) : null);
      return res.status(200).json({ maxMembers: MAX_MEMBERS, voucher: of('voucher') });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.action === 'create') return create(sql, user, body, res);
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (err) {
    console.error('ny27-passes error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};
module.exports.TABLE = TABLE;
module.exports.PAY = PAY;
module.exports.ensure = ensure;
module.exports.find = find;
module.exports.gateRows = gateRows;
module.exports.totals = totals;
