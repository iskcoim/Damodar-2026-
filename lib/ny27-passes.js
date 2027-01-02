// Welcome 2027 — Voucher bookings (one QR code for a whole department).
// Kept in their own table so they never count in online money, participants, leads or seat counters.
// Event volunteers are free. For regular volunteers staff enter the amount collected; it counts only in the dashboard's
// Total collected. The volunteer type decides the wristband colour at the gate.
// No mobile numbers are taken and nothing is sent to anyone.
// GET: the bookings the signed-in person may see. POST { action: 'create' } or { action: 'update' } (volunteer type and amount).
const crypto = require('crypto');
const A = require('./ny27-auth');
const D = require('./ny27-db');
const R = require('./ny27-repeat');

const TABLE = 'newyear2027_passes';
// No longer written to; Cash Handover still reads it.
const PAY = 'newyear2027_voucher_payments';
const REF = /^NY-[A-F0-9]{10}$/;
const TYPES = {
  voucher: { perm: 'voucher_bookings', ticket: 'Voucher Pass', groupLabel: 'Department' },
};
const MAX_MEMBERS = 100;
const MAX_AMOUNT = 200000;
const VOLUNTEERS = ['event', 'regular'];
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
    .then(() => sql.query(`alter table ${TABLE} add column if not exists collected integer`))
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

/** Everything collected for voucher bookings, for the dashboard's Voucher amount card. */
async function collectedTotal(sql) {
  await ensure(sql);
  const r = await sql.query(`select coalesce(sum(collected), 0)::int as n from ${TABLE} where type = 'voucher'`);
  return (r[0] && Number(r[0].n)) || 0;
}

/** Voucher money department by department, with the HOD, for the dashboard's Accounts section. */
async function departmentTotals(sql) {
  await ensure(sql);
  const rows = await sql.query(`select name, grp, seats, volunteer, collected from ${TABLE} where type = 'voucher' order by id`);
  const by = new Map();
  rows.forEach((r) => {
    const key = String(r.grp).trim().toLowerCase();
    const d = by.get(key) || { department: r.grp, hods: [], regular: 0, event: 0, unmarked: 0, amount: 0 };
    if (!d.hods.some((h) => h.toLowerCase() === String(r.name).toLowerCase())) d.hods.push(r.name);
    d[r.volunteer === 'regular' || r.volunteer === 'event' ? r.volunteer : 'unmarked'] += Number(r.seats) || 1;
    d.amount += Number(r.collected) || 0;
    by.set(key, d);
  });
  return [...by.values()].sort((a, b) => b.amount - a.amount || a.department.localeCompare(b.department));
}

const out = (r) => ({
  volunteer: r.volunteer || null, collected: Number(r.collected) || 0,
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

  // A page opened before the types existed sends none: saved without a type, with nothing collected.
  const volunteer = body.volunteer === undefined ? null : String(body.volunteer);
  if (volunteer !== null && !VOLUNTEERS.includes(volunteer)) return bad('Please choose the volunteer type.');
  const collected = volunteer === 'regular' ? Number(body.collected) : 0;
  if (volunteer === 'regular' && (!Number.isInteger(collected) || collected < 1 || collected > MAX_AMOUNT)) return bad('Please enter the collected amount in whole rupees.');

  if (A.throttled(`passes:${user.id}`, 150, 3600000)) return res.status(429).json({ error: 'Too many bookings in a short time. Please wait a little.' });

  // The same department entered twice would give two QR codes. Ask before saving again.
  const same = await sql.query(`select reference from ${TABLE} where type = 'voucher' and lower(grp) = $1 limit 1`, [grp.toLowerCase()]);
  if (same.length && body.again !== true) {
    return res.status(409).json({ duplicate: true, error: `A voucher booking for ${grp} is already saved (${same[0].reference}).` });
  }

  const reference = `NY-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  await sql.query(
    `insert into ${TABLE} (reference, type, name, phone, grp, seats, members, booked_by, booked_by_id, volunteer, collected)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [reference, type, name, '', grp, seats, '[]', user.name, String(user.id), volunteer, collected]);
  console.log(`ny27-passes ${reference} ${type} ${volunteer || '-'} x${seats} collected ${collected} by ${user.email}`);
  const row = (await sql.query(`select * from ${TABLE} where reference = $1`, [reference]))[0];
  return res.status(200).json({ ok: true, pass: out(row) });
}

// Sets the volunteer type (and, for regular volunteers, the amount) on a booking already saved.
async function update(sql, user, body, res) {
  if (!user.perms.includes(TYPES.voucher.perm)) return res.status(403).json({ error: 'You do not have access to voucher bookings.' });
  if (!R.mayBook(user)) return res.status(403).json({ error: R.CLOSED_STAFF });
  const bad = (error) => res.status(400).json({ error });
  const ref = String(body.ref || '').trim().toUpperCase();
  const before = REF.test(ref) ? (await sql.query(`select volunteer, collected from ${TABLE} where reference = $1 and type = 'voucher'`, [ref]))[0] : null;
  if (!before) return res.status(404).json({ error: 'Booking not found.' });
  const volunteer = String(body.volunteer || '');
  if (!VOLUNTEERS.includes(volunteer)) return bad('Please choose the volunteer type.');
  const collected = volunteer === 'regular' ? Number(body.collected) : 0;
  if (volunteer === 'regular' && (!Number.isInteger(collected) || collected < 1 || collected > MAX_AMOUNT)) return bad('Please enter the collected amount in whole rupees.');
  const row = (await sql.query(`update ${TABLE} set volunteer = $2, collected = $3 where reference = $1 returning *`, [ref, volunteer, collected]))[0];
  console.log(`ny27-passes ${ref} changed ${before.volunteer || '-'}/${Number(before.collected) || 0} to ${volunteer}/${collected} by ${user.email}`);
  return res.status(200).json({ ok: true, pass: out(row) });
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
      const of = (t) => (types.includes(t) ? rows.filter((r) => r.type === t).map(out) : null);
      return res.status(200).json({ maxMembers: MAX_MEMBERS, voucher: of('voucher') });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.action === 'create') return create(sql, user, body, res);
    if (body.action === 'update') return update(sql, user, body, res);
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
module.exports.collectedTotal = collectedTotal;
module.exports.departmentTotals = departmentTotals;
