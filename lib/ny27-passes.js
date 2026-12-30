// Welcome 2027 — Voucher bookings (one QR code for a whole department).
// Kept in their own table so they never count in online money, participants, leads or seat counters.
// The money for a department is collected by staff and recorded in its own table; it shows in Cash Handover.
// GET: the bookings the signed-in person may see. POST { action: 'create' | 'collect' | 'uncollect' | 'send' | 'hand' }.
const crypto = require('crypto');
const A = require('./ny27-auth');
const D = require('./ny27-db');
const Log = require('./ny27-log');
const { sendPass, enabled: whatsappOn } = require('./ny27-whatsapp');

const TABLE = 'newyear2027_passes';
const PAY = 'newyear2027_voucher_payments';
const MODES = ['Cash', 'UPI'];
// Each person on a voucher pays the Standard ticket price. Required here, not at the top, to avoid a loop of requires.
const price = () => require('../api/newyear2027').TICKETS.nyd.price;
const REF = /^NY-[A-F0-9]{10}$/;
const TYPES = {
  voucher: { perm: 'voucher_bookings', ticket: 'Voucher Pass', groupLabel: 'Department' },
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
    .then(() => sql.query(`create table if not exists ${PAY} (
      id bigint generated always as identity primary key,
      reference text not null, amount integer not null, mode text not null, note text,
      collected_by text not null, collected_by_id text not null, created_at timestamptz not null default now(),
      cancelled_at timestamptz, cancelled_by text)`))
    .catch((e) => { ready = null; throw e; });
  await ready;
}

const totalOf = (r) => (Number(r.seats) || 1) * price();
const paidOf = (payments) => payments.reduce((s, p) => s + (p.cancelled_at ? 0 : Number(p.amount) || 0), 0);
const paymentsOf = (sql, reference) => sql.query(`select * from ${PAY} where reference = $1 order by id`, [reference]);

/** Checks an amount staff say they collected. It may be more than what is to be collected, never less: there is no part payment. */
function readPayment(body, due) {
  const amount = Number(body && body.amount);
  if (!Number.isInteger(amount) || amount < 1) return { error: 'Enter the amount collected in whole rupees.' };
  if (amount < due) return { error: `Please collect at least ₹${due}.` };
  if (amount > 1000000) return { error: 'That amount looks too big. Please check it.' };
  const mode = MODES.includes(body.mode) ? body.mode : null;
  if (!mode) return { error: 'Please choose Cash or UPI.' };
  const note = mode === 'UPI' ? String(body.note ?? '').replace(/\s+/g, '').slice(0, 120) : null;
  if (mode === 'UPI' && !/^(?=.*\d)[A-Za-z0-9]{8,35}$/.test(note)) return { error: 'Please enter the UPI transaction ID.' };
  return { amount, mode, note };
}

const savePayment = (sql, reference, p, user) => sql.query(
  `insert into ${PAY} (reference, amount, mode, note, collected_by, collected_by_id) values ($1, $2, $3, $4, $5, $6)`,
  [reference, p.amount, p.mode, p.note, user.name, String(user.id)]);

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

const out = (r, payments = []) => ({
  total: totalOf(r), collected: paidOf(payments),
  payments: payments.map((p) => ({ id: String(p.id), amount: Number(p.amount), mode: p.mode, note: p.note || '', by: A.staffName(p.collected_by_id, p.collected_by), at: p.created_at, cancelledAt: p.cancelled_at || null, cancelledBy: p.cancelled_by || null })),
  reference: r.reference, type: r.type, name: r.name, phone: r.phone, email: r.email || null, group: r.grp, seats: Number(r.seats) || 1,
  members: membersOf(r).map((m) => ({ name: m.name, phone: m.phone, sentAt: m.sentAt || null, openedAt: m.openedAt || null, error: m.error || null })),
  booked_by: A.staffName(r.booked_by_id, r.booked_by), created_at: r.created_at,
  checked_in_at: r.checked_in_at || null, checked_in_by: r.checked_in_by || null, entered_count: r.entered_count || null,
});

/** Sends the department's QR code to the chosen people and notes what happened to each. */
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
  const type = body.type === 'voucher' ? 'voucher' : null;
  if (!type) return res.status(400).json({ error: 'Unknown booking type.' });
  if (!user.perms.includes(TYPES[type].perm)) return res.status(403).json({ error: `You do not have access to ${type} bookings.` });
  const bad = (error) => res.status(400).json({ error });

  const name = clean(body.name, 80);
  if (name.length < 2 || hasLink(name)) return bad('Please enter the name of the HOD.');
  const grp = clean(body.department, 60);
  if (grp.length < 2 || hasLink(grp)) return bad('Please enter the department name.');
  const list = Array.isArray(body.members) ? body.members : [];
  if (!list.length || list.length > MAX_MEMBERS) return bad(`People must be between 1 and ${MAX_MEMBERS}.`);
  const members = list.map((m, i) => ({ name: i === 0 ? name : clean(m && m.name, 80), phone: mobileOf(m && m.phone) }));
  for (let i = 0; i < members.length; i++) {
    if (members[i].name.length < 2 || hasLink(members[i].name)) return bad(`Please enter the name of person ${i + 1}.`);
    if (!validMobile(members[i].phone)) return bad(`Please enter a valid 10-digit mobile number for person ${i + 1}.`);
  }
  const phone = members[0].phone;

  const payment = readPayment(body.payment, members.length * price());
  if (payment.error) return bad(payment.error);

  if (A.throttled(`passes:${user.id}`, 150, 3600000)) return res.status(429).json({ error: 'Too many bookings in a short time. Please wait a little.' });

  // The same department entered twice would give two QR codes. Ask before saving again.
  const same = await sql.query(`select reference from ${TABLE} where type = 'voucher' and lower(grp) = $1 limit 1`, [grp.toLowerCase()]);
  if (same.length && body.again !== true) {
    return res.status(409).json({ duplicate: true, error: `A voucher booking for ${grp} is already saved (${same[0].reference}).` });
  }

  const reference = `NY-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  await sql.query(
    `insert into ${TABLE} (reference, type, name, phone, grp, seats, members, booked_by, booked_by_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [reference, type, name, phone, grp, members.length, JSON.stringify(members), user.name, String(user.id)]);
  await savePayment(sql, reference, payment, user);
  console.log(`ny27-passes ${reference} ${type} x${members.length} ${payment.mode} ${payment.amount} by ${user.email}`);

  // The department's messages are sent in batches, asked for by the screen.
  const whatsapp = whatsappOn() ? 'pending' : 'off';
  const row = (await sql.query(`select * from ${TABLE} where reference = $1`, [reference]))[0];
  return res.status(200).json({ ok: true, pass: out(row, await paymentsOf(sql, reference)), whatsapp });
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
      const paid = new Map();
      (await sql.query(`select * from ${PAY} order by id`)).forEach((p) => { if (!paid.has(p.reference)) paid.set(p.reference, []); paid.get(p.reference).push(p); });
      const of = (t) => (types.includes(t) ? rows.filter((r) => r.type === t).map((r) => out(r, paid.get(r.reference))) : null);
      return res.status(200).json({ maxMembers: MAX_MEMBERS, price: price(), whatsappOn: whatsappOn(), voucher: of('voucher') });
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
    const fresh = async (extra, code = 200) => res.status(code).json({ ok: code === 200, ...extra, pass: out((await sql.query(`select * from ${TABLE} where reference = $1`, [ref]))[0], await paymentsOf(sql, ref)) });

    if (body.action === 'collect') {
      const before = paidOf(await paymentsOf(sql, ref));
      // "seen" = what was already collected when the button was pressed, so a double tap cannot count the same money twice.
      if (Number(body.seen) !== before) return fresh({ error: 'These numbers have just changed. Please check and try again.' }, 409);
      if (before >= totalOf(row)) return fresh({ error: 'The full amount is already collected.' }, 409);
      const payment = readPayment(body, totalOf(row) - before);
      if (payment.error) return res.status(400).json({ error: payment.error });
      await savePayment(sql, ref, payment, user);
      console.log(`ny27-passes ${ref} collected ${payment.mode} ${payment.amount} by ${user.email}`);
      return fresh();
    }
    if (body.action === 'uncollect') {
      if (user.role !== 'super') return res.status(403).json({ error: 'Only the super admin can cancel a payment.' });
      const entry = (await paymentsOf(sql, ref)).find((p) => String(p.id) === String(body.id) && !p.cancelled_at);
      if (!entry) return res.status(409).json({ error: 'This entry is already cancelled.' });
      if (entry.mode === 'Cash') {
        const who = (await require('./ny27-accounts').statement(sql, entry.collected_by_id)).people[0];
        if (!who || who.due < Number(entry.amount)) return res.status(409).json({ error: 'This cash is already handed over. Cancel that "received" entry in Cash Handover first.' });
      }
      await sql.query(`update ${PAY} set cancelled_at = now(), cancelled_by = $2 where id = $1 and cancelled_at is null`, [entry.id, user.name]);
      console.log(`ny27-passes ${ref} payment ${entry.id} cancelled by ${user.email}`);
      return fresh();
    }

    if (D.entered(row) >= (Number(row.seats) || 1)) return res.status(409).json({ error: 'Everyone on this booking has entered. No ticket was sent.' });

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
module.exports.PAY = PAY;
module.exports.ensure = ensure;
module.exports.find = find;
module.exports.gateRows = gateRows;
