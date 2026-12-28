// Welcome 2027 — Voucher bookings (one QR code for a whole department) and Volunteer bookings.
// These are free passes, kept in their own table so they never count in money, participants, leads or seat counters.
// GET: the bookings the signed-in person may see. POST { action: 'create' | 'send' | 'hand' }.
const crypto = require('crypto');
const A = require('./ny27-auth');
const D = require('./ny27-db');
const Log = require('./ny27-log');
const { sendPass, enabled: whatsappOn } = require('./ny27-whatsapp');

const TABLE = 'newyear2027_passes';
const REF = /^NY-[A-F0-9]{10}$/;
const TEAMS = ['Registration Desk', 'Kirtan Team', 'Games Team', 'Prasadam Team', 'Campfire', 'MC'];
const TYPES = {
  voucher: { perm: 'voucher_bookings', ticket: 'Voucher Pass', groupLabel: 'Department' },
  volunteer: { perm: 'volunteer_bookings', ticket: 'Volunteer Pass', groupLabel: 'Team' },
};
const MAX_MEMBERS = 100;
// Messages are sent a few at a time, so one request never runs longer than the hosting allows.
const BATCH = 5;

const clean = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const hasLink = (v) => /(https?:\/\/|www\.|\.(com|net|org|ru|xyz|top|info)\b)/i.test(v);
const isEmail = (v) => /^\S+@\S+\.\S+$/.test(v);
const mobileOf = (v) => String(v || '').replace(/\D/g, '').slice(-10);
const validMobile = (p) => /^[6-9]\d{9}$/.test(p);

let ready = null;
async function ensure(sql) {
  ready = ready || sql.query(`create table if not exists ${TABLE} (
    id bigint generated always as identity primary key,
    reference text not null unique, type text not null, name text not null, phone text not null, email text,
    grp text not null, seats integer not null default 1, members text not null,
    booked_by text, booked_by_id text, created_at timestamptz not null default now(),
    checked_in_at timestamptz, checked_in_by text, checked_in_by_id text, entered_count integer)`)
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

const out = (r) => ({
  reference: r.reference, type: r.type, name: r.name, phone: r.phone, email: r.email || null, group: r.grp, seats: Number(r.seats) || 1,
  members: membersOf(r).map((m) => ({ name: m.name, phone: m.phone, sentAt: m.sentAt || null, openedAt: m.openedAt || null, error: m.error || null })),
  booked_by: A.staffName(r.booked_by_id, r.booked_by), created_at: r.created_at,
  checked_in_at: r.checked_in_at || null, checked_in_by: r.checked_in_by || null, entered_count: r.entered_count || null,
});

/** Sends the department's (or volunteer's) QR code to the chosen people and notes what happened to each. */
async function deliver(sql, reference, indexes, req, { by, how, again = true }) {
  const row = (await sql.query(`select * from ${TABLE} where reference = $1 limit 1`, [reference]))[0];
  const members = membersOf(row), type = TYPES[row.type];
  const result = new Map(); // one message per number, also when two people share it
  // In a send to the whole department, a number that already has the code is not messaged a second time.
  if (!again) members.forEach((m) => { if (m.sentAt) result.set(m.phone, Promise.resolve({ ok: true, repeat: true })); });
  await Promise.all(indexes.map((i) => {
    const m = members[i];
    if (!result.has(m.phone)) {
      result.set(m.phone, sendPass(req, {
        reference, phone: m.phone, name: m.name, ticket: `${type.ticket} - ${row.grp}`, people: Number(row.seats) || 1,
      }, { resend: row.type === 'voucher' || Boolean(m.sentAt) }));
    }
    return result.get(m.phone);
  }));
  // Read again before writing, so another send finishing meanwhile is not lost.
  const now = membersOf((await sql.query(`select members from ${TABLE} where reference = $1`, [reference]))[0]);
  let sent = 0, failed = 0;
  for (const i of indexes) {
    const r = await result.get(members[i].phone);
    if (r.repeat) { sent++; now[i] = { ...now[i], sentAt: new Date().toISOString(), error: null }; continue; }
    if (r.ok) { sent++; now[i] = { ...now[i], sentAt: new Date().toISOString(), error: null }; }
    else { failed++; now[i] = { ...now[i], error: String(r.error || 'not accepted').slice(0, 200) }; }
    await Log.add(sql, reference, { kind: 'ticket', how, ok: r.ok, error: r.ok ? null : `${members[i].name}: ${r.error}`, by });
  }
  await sql.query(`update ${TABLE} set members = $2 where reference = $1`, [reference, JSON.stringify(now)]);
  return { sent, failed };
}

async function create(sql, user, body, req, res) {
  const type = body.type === 'volunteer' ? 'volunteer' : body.type === 'voucher' ? 'voucher' : null;
  if (!type) return res.status(400).json({ error: 'Unknown booking type.' });
  if (!user.perms.includes(TYPES[type].perm)) return res.status(403).json({ error: `You do not have access to ${type} bookings.` });
  const bad = (error) => res.status(400).json({ error });

  let name, phone, email = null, grp, members;
  if (type === 'voucher') {
    name = clean(body.name, 80);
    if (name.length < 2 || hasLink(name)) return bad('Please enter the name of the HOD.');
    grp = clean(body.department, 60);
    if (grp.length < 2 || hasLink(grp)) return bad('Please enter the department name.');
    const list = Array.isArray(body.members) ? body.members : [];
    if (!list.length || list.length > MAX_MEMBERS) return bad(`People must be between 1 and ${MAX_MEMBERS}.`);
    members = list.map((m, i) => ({ name: i === 0 ? name : clean(m && m.name, 80), phone: mobileOf(m && m.phone) }));
    for (let i = 0; i < members.length; i++) {
      if (members[i].name.length < 2 || hasLink(members[i].name)) return bad(`Please enter the name of person ${i + 1}.`);
      if (!validMobile(members[i].phone)) return bad(`Please enter a valid 10-digit mobile number for person ${i + 1}.`);
    }
    phone = members[0].phone;
  } else {
    name = clean(body.name, 80);
    if (name.length < 2 || hasLink(name)) return bad('Please enter the volunteer’s name.');
    phone = mobileOf(body.phone);
    if (!validMobile(phone)) return bad('Please enter a valid 10-digit mobile number.');
    email = clean(body.email, 120) || null;
    if (email && !isEmail(email)) return bad('That email address does not look right.');
    grp = TEAMS.includes(body.team) ? body.team : null;
    if (!grp) return bad('Please choose the team.');
    members = [{ name, phone }];
  }

  if (A.throttled(`passes:${user.id}`, 150, 3600000)) return res.status(429).json({ error: 'Too many bookings in a short time. Please wait a little.' });

  // The same department, or the same volunteer, entered twice would give two QR codes. Ask before saving again.
  const same = type === 'voucher'
    ? await sql.query(`select reference, booked_by from ${TABLE} where type = 'voucher' and lower(grp) = $1 limit 1`, [grp.toLowerCase()])
    : await sql.query(`select reference, grp from ${TABLE} where type = 'volunteer' and phone = $1 and lower(name) = $2 limit 1`, [phone, name.toLowerCase()]);
  if (same.length && body.again !== true) {
    return res.status(409).json({
      duplicate: true,
      error: type === 'voucher' ? `A voucher booking for ${grp} is already saved (${same[0].reference}).`
        : `${name} is already added as a volunteer in ${same[0].grp} (${same[0].reference}).`,
    });
  }

  const reference = `NY-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  await sql.query(
    `insert into ${TABLE} (reference, type, name, phone, email, grp, seats, members, booked_by, booked_by_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [reference, type, name, phone, email, grp, members.length, JSON.stringify(members), user.name, String(user.id)]);
  console.log(`ny27-passes ${reference} ${type} x${members.length} by ${user.email}`);

  // A volunteer's ticket goes at once. A department's messages are sent in batches, asked for by the screen.
  let whatsapp = whatsappOn() ? 'pending' : 'off';
  if (type === 'volunteer' && whatsappOn()) {
    const r = await deliver(sql, reference, [0], req, { by: user.name, how: 'auto' });
    whatsapp = r.sent ? 'sent' : 'failed';
  }
  const row = (await sql.query(`select * from ${TABLE} where reference = $1`, [reference]))[0];
  return res.status(200).json({ ok: true, pass: out(row), whatsapp });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const user = await A.currentUser(req);
    if (!user) return res.status(401).json({ error: 'Please sign in.' });
    const types = Object.keys(TYPES).filter((t) => user.perms.includes(TYPES[t].perm));
    if (!types.length) return res.status(403).json({ error: 'You do not have access to voucher or volunteer bookings.' });
    const sql = D.getSql();
    if (!sql) return res.status(503).json({ error: 'No database is connected here.' });
    await ensure(sql);

    if (req.method === 'GET') {
      const rows = await sql.query(`select * from ${TABLE} order by id desc limit 2000`);
      const of = (t) => (types.includes(t) ? rows.filter((r) => r.type === t).map(out) : null);
      return res.status(200).json({ teams: TEAMS, maxMembers: MAX_MEMBERS, whatsappOn: whatsappOn(), voucher: of('voucher'), volunteer: of('volunteer') });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.action === 'create') return create(sql, user, body, req, res);

    const ref = String(body.ref || '').trim().toUpperCase();
    const row = REF.test(ref) ? (await sql.query(`select * from ${TABLE} where reference = $1 limit 1`, [ref]))[0] : null;
    if (!row) return res.status(404).json({ error: 'Booking not found.' });
    if (!types.includes(row.type)) return res.status(403).json({ error: 'You do not have access to this booking.' });
    const members = membersOf(row);
    const one = body.index === undefined ? null : Number(body.index);
    if (one !== null && !(Number.isInteger(one) && one >= 0 && one < members.length)) return res.status(400).json({ error: 'Unknown person.' });
    if (D.entered(row) >= (Number(row.seats) || 1)) return res.status(409).json({ error: 'Everyone on this booking has entered. No ticket was sent.' });
    const fresh = async (extra) => res.status(200).json({ ok: true, ...extra, pass: out((await sql.query(`select * from ${TABLE} where reference = $1`, [ref]))[0]) });

    // Staff opened WhatsApp to send it themselves: nothing is sent from here, it is only noted.
    if (body.action === 'hand') {
      if (one === null) return res.status(400).json({ error: 'Unknown person.' });
      members[one].openedAt = new Date().toISOString();
      await sql.query(`update ${TABLE} set members = $2 where reference = $1`, [ref, JSON.stringify(members)]);
      await Log.add(sql, ref, { kind: 'ticket', how: 'hand', ok: true, by: user.name });
      return fresh();
    }
    if (body.action !== 'send') return res.status(400).json({ error: 'Unknown action.' });
    if (!whatsappOn()) return res.status(503).json({ error: 'Automatic WhatsApp is not connected yet.' });
    if (A.throttled(`passsend:${user.id}`, 600, 3600000)) return res.status(429).json({ error: 'Too many messages in an hour. Please wait a little.' });

    // One person, or the next few of the department. "resend" includes people who already have it.
    const from = Math.max(0, Math.floor(Number(body.from) || 0));
    const indexes = one !== null ? [one]
      : members.map((m, i) => i).slice(from, from + BATCH).filter((i) => body.resend === true || !members[i].sentAt);
    const counts = indexes.length ? await deliver(sql, ref, indexes, req, { by: user.name, how: 'button', again: one !== null || body.resend === true }) : { sent: 0, failed: 0 };
    return fresh({ ...counts, next: one !== null || from + BATCH >= members.length ? null : from + BATCH });
  } catch (err) {
    console.error('ny27-passes error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};
module.exports.TABLE = TABLE;
module.exports.ensure = ensure;
module.exports.find = find;
module.exports.gateRows = gateRows;
