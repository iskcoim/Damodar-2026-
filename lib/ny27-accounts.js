// Welcome 2027 — cash handover for manual individual bookings (staff console). Voucher bookings are not part of it.
// Cash taken for a booking stays with the person who collected it until the super admin records it as received.
// UPI is already paid to the temple, so it is not listed here. The full accounts are for the super admin only, and only the super admin
// records money received. Anyone else who books is told one thing: how much they still have to pay.
const A = require('./ny27-auth');
const D = require('./ny27-db');

const RETURNS = 'newyear2027_cash_returns';
let ready = null;
async function ensure(sql) {
  ready = ready || (async () => {
    await D.ensureCheckinColumns(sql);
    await sql.query(`alter table ${D.TABLE} add column if not exists payment_mode text, add column if not exists payment_note text,
      add column if not exists booked_by text, add column if not exists booked_by_id text`);
    await sql.query(`create table if not exists ${RETURNS} (
      id bigint generated always as identity primary key,
      staff_id text not null, staff_name text not null, amount integer not null, note text,
      received_by text not null, created_at timestamptz not null default now(),
      cancelled_at timestamptz, cancelled_by text)`);
  })().catch((e) => { ready = null; throw e; });
  await ready;
}

const sum = (list) => list.reduce((s, r) => s + (Number(r.amount) || 0), 0);

// Tickets sold are counted in people, split by the three options a manual booking can have.
const optionOf = (title) => (/special|premium/i.test(title) ? 'special' : /standard/i.test(title) ? 'standard' : 'event');
const noTickets = () => ({ tickets: 0, standard: 0, special: 0, event: 0 });
const BOOKS = ['manual_bookings', 'voucher_bookings']; // who may open this page

// scope: a staff id to see only that person, or null for everyone.
async function statement(sql, scope) {
  const only = scope ? [String(scope)] : [];
  const bookings = await sql.query(`select reference, name, ticket, seats, amount, payment_mode, payment_note, booked_by, booked_by_id, created_at, checked_in_at, entered_count
    from ${D.TABLE} where page_source = 'manual' and status = 'paid' and payment_mode is distinct from 'UPI'${scope ? ' and booked_by_id = $1' : ''} order by created_at desc`, only);
  const returns = await sql.query(`select * from ${RETURNS}${scope ? ' where staff_id = $1' : ''} order by created_at desc`, only);

  const by = new Map();
  const person = (id, name) => {
    if (!by.has(id)) by.set(id, { id, name, bookings: 0, ...noTickets(), cash: 0, given: 0 });
    return by.get(id);
  };
  // The full accounts list everyone who may book manually, also those with nothing yet.
  // Anyone who booked and later lost access stays listed below through their bookings.
  if (!scope) {
    person('super', A.staffName('super', 'Super Admin'));
    (await A.store.list()).filter((s) => s.status === 'approved' && s.perms.includes('manual_bookings')).forEach((s) => person(String(s.id), s.name));
  }
  bookings.forEach((b) => { // newest first
    const p = person(String(b.booked_by_id), A.staffName(b.booked_by_id, b.booked_by) || 'Unknown');
    p.bookings += 1;
    p.tickets += Number(b.seats) || 1;
    p[optionOf(b.ticket)] += Number(b.seats) || 1;
    p.cash += Number(b.amount) || 0;
  });
  returns.forEach((r) => { const p = person(String(r.staff_id), A.staffName(r.staff_id, r.staff_name)); if (!r.cancelled_at) p.given += Number(r.amount) || 0; });
  const people = [...by.values()].map((p) => ({ ...p, due: p.cash - p.given })).sort((a, b) => b.due - a.due || a.name.localeCompare(b.name));

  const log = bookings.map((b) => ({
    type: 'booking', at: b.created_at, staffId: String(b.booked_by_id), staff: A.staffName(b.booked_by_id, b.booked_by) || 'Unknown', amount: Number(b.amount) || 0,
    mode: 'Cash', customer: b.name, ticket: D.kindLabel(b.ticket), seats: Number(b.seats) || 1, reference: b.reference, note: b.payment_note || '',
  })).concat(returns.map((r) => ({
    type: 'received', id: String(r.id), at: r.created_at, staffId: String(r.staff_id), staff: A.staffName(r.staff_id, r.staff_name), amount: Number(r.amount) || 0,
    note: r.note || '', by: r.received_by, cancelledAt: r.cancelled_at || null, cancelledBy: r.cancelled_by || null,
  }))).sort((a, b) => new Date(b.at) - new Date(a.at));

  const total = (k) => people.reduce((s, p) => s + p[k], 0);
  const count = { bookings: bookings.length, entered: bookings.reduce((s, b) => s + D.entered(b), 0) };
  Object.keys(noTickets()).forEach((k) => { count[k] = people.reduce((s, p) => s + p[k], 0); });
  return { people, log, totals: { ...count, cash: total('cash'), given: total('given'), due: total('due') } };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const user = await A.currentUser(req);
    if (!user) return res.status(401).json({ error: 'Please sign in.' });
    if (!BOOKS.some((k) => user.perms.includes(k))) return res.status(403).json({ error: 'You do not have access to cash handover.' });
    const sql = D.getSql();
    if (!sql) return res.status(503).json({ error: 'No database is connected here.' });
    await ensure(sql);
    const isSuper = user.role === 'super';
    const reply = async (code, extra) => res.status(code).json({ scope: 'all', ...extra, ...(await statement(sql, null)) });

    if (req.method === 'GET') {
      if (isSuper) return reply(200);
      return res.status(200).json({ scope: 'mine', due: Math.max(0, (await statement(sql, user.id)).totals.due) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
    if (!isSuper) return res.status(403).json({ error: 'Only the super admin can record money received.' });
    const b = req.body && typeof req.body === 'object' ? req.body : {};

    if (b.action === 'cancel') {
      const id = String(b.id || '');
      if (!/^\d+$/.test(id)) return res.status(400).json({ error: 'Unknown entry.' });
      const done = await sql.query(`update ${RETURNS} set cancelled_at = now(), cancelled_by = $2 where id = $1 and cancelled_at is null returning id`, [id, user.name]);
      if (!done.length) return res.status(409).json({ error: 'This entry is already cancelled.' });
      console.log(`ny27-accounts cancelled entry ${id} by ${user.email}`);
      return reply(200, { ok: true });
    }

    if (b.action !== 'receive') return res.status(400).json({ error: 'Unknown action.' });
    const staffId = String(b.staffId || '');
    const amount = Number(b.amount);
    if (!Number.isInteger(amount) || amount < 1) return res.status(400).json({ error: 'Enter the amount in whole rupees.' });
    const note = String(b.note || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const person = (await statement(sql, staffId)).people[0];
    if (!person) return res.status(404).json({ error: 'No bookings found for this person.' });
    // "seen" = what was already received when the button was pressed, so a double tap cannot count the same cash twice.
    if (Number(b.seen) !== person.given) return reply(409, { error: 'These numbers have just changed. Please check and try again.' });
    if (amount > person.due) return res.status(400).json({ error: person.due > 0 ? `${person.name} only has ₹${person.due} left to give.` : `${person.name} has nothing left to give.` });
    await sql.query(`insert into ${RETURNS} (staff_id, staff_name, amount, note, received_by) values ($1, $2, $3, $4, $5)`,
      [staffId, person.name, amount, note || null, user.name]);
    console.log(`ny27-accounts received ${amount} from staff ${staffId} by ${user.email}`);
    return reply(200, { ok: true });
  } catch (err) {
    console.error('ny27-accounts error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};
module.exports.statement = async (sql, scope) => { await ensure(sql); return statement(sql, scope); };
