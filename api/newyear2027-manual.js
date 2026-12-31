// Welcome 2027 — manual bookings (staff console, permission "manual_bookings").
// A staff member records a booking for someone who paid offline (cash / UPI).
// It is saved as a PAID booking, so it counts in Total collected, participants and the public seat counter.
const crypto = require('crypto');
const { sendTicket } = require('../lib/ny27-whatsapp');
const { neon } = require('@neondatabase/serverless');
const A = require('../lib/ny27-auth');
const { TICKETS, donorSeats, claimedSeats } = require('./newyear2027');
const R = require('../lib/ny27-repeat');

const TABLE = 'newyear2027_registrations';
const FESTIVAL = 'Welcome 2027 with Krishna — New Year Celebration';
const MODES = ['Cash', 'UPI'];
const MANUAL_TICKETS = ['nyd', 'nyp', 'nyc']; // Standard, Special and Event Entry (event only)
const priceOf = (key) => (key === 'nyc' ? R.EVENT_PRICE : TICKETS[key].price);
const ALREADY = 'This mobile number has already used its one repeat booking.';
const DONOR_FULL = 'Donor passes are closed: 1,000 participants have been reached.';
const clean = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const hasLink = (v) => /(https?:\/\/|www\.|\.(com|net|org|ru|xyz|top|info)\b)/i.test(v);
const isEmail = (v) => /^\S+@\S+\.\S+$/.test(v);

const getSql = () => (process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null);
const memory = [];
let ready = null;
async function ensure(sql) {
  ready = ready || (async () => {
    await sql.query(`create table if not exists ${TABLE} (
      id bigint generated always as identity primary key,
      festival text not null, ticket text not null, scheme_id text, name text not null, phone text not null,
      email text, amount integer not null, reference text not null unique, status text not null default 'created',
      created_at timestamptz not null default now())`);
    await sql.query(`alter table ${TABLE} add column if not exists session_id text, add column if not exists contact_id text,
      add column if not exists receipt_id text, add column if not exists payment_id text,
      add column if not exists paid_at timestamptz, add column if not exists failure_reason text,
      add column if not exists seats integer not null default 1, add column if not exists participants text,
      add column if not exists utm_source text, add column if not exists utm_medium text, add column if not exists utm_campaign text,
      add column if not exists utm_term text, add column if not exists utm_content text, add column if not exists page_source text`);
    await sql.query(`alter table ${TABLE} add column if not exists payment_mode text, add column if not exists payment_note text,
      add column if not exists booked_by text, add column if not exists booked_by_id text, add column if not exists repeat_of text,
      add column if not exists repeat_phone text`);
    // Filled only on repeat bookings, so two staff pressing at once still cannot give one number two repeats.
    await sql.query(`create unique index if not exists ny27_one_repeat on ${TABLE} (repeat_phone)`);
  })().catch((e) => { ready = null; throw e; });
  await ready;
}

const OUT = ['reference', 'name', 'phone', 'email', 'ticket', 'seats', 'participants', 'amount', 'payment_mode', 'payment_note', 'booked_by', 'repeat_of', 'created_at', 'checked_in_at', 'checked_in_by', 'entered_count'];
const out = (r) => { const o = {}; OUT.forEach((k) => { o[k] = r[k] ?? null; }); o.booked_by = A.staffName(r.booked_by_id, o.booked_by); return o; };

/** Free donor seats this number still has: what the donor page would allow, less what it has already booked. */
async function donorLeft(phone) {
  const total = (await donorSeats(phone, true)) || 0;
  const claimed = total ? await claimedSeats(phone) : 0;
  return { total, claimed, left: Math.max(0, total - claimed) };
}
const noSeats = (d) => (d.total ? `All ${d.total} donor seat${d.total === 1 ? ' is' : 's are'} already booked for this number.` : 'No donor seats were found for this mobile number.');

async function donorPass(req, res, sql, user, b) {
  if (!sql) return res.status(500).json({ error: 'The database is not connected.' });
  const name = clean(b.name, 80);
  if (name.length < 2 || hasLink(name)) return res.status(400).json({ error: 'Please enter the donor’s full name.' });
  const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
  const email = clean(b.email, 120);
  if (email && !isEmail(email)) return res.status(400).json({ error: 'That email address does not look right.' });
  const seats = Math.floor(Number(b.seats));
  if (!Number.isFinite(seats) || seats < 1) return res.status(400).json({ error: 'Please choose how many seats.' });
  const d = await donorLeft(phone);
  if (!d.left) return res.status(403).json({ error: noSeats(d) });
  if (seats > d.left) return res.status(400).json({ error: `Only ${d.left} donor seat${d.left === 1 ? ' is' : 's are'} left for this number.` });
  if (A.throttled(`manual:${user.id}`, 60, 3600000)) return res.status(429).json({ error: 'Too many bookings in a short time. Please wait a little.' });

  const reference = `NY-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  await sql.query(
    `insert into ${TABLE} (festival, ticket, name, phone, email, amount, seats, participants, reference, status, page_source, entitled, booked_by, booked_by_id)
     values ($1,$2,$3,$4,$5,0,$6,$7,$8,'free','donor-desk',$9,$10,$11)`,
    [FESTIVAL, 'Welcome 2027 — Reserved Seat', name, phone, email || null, seats, name, reference, d.total, user.name, String(user.id)]);
  // Two saves at the same moment can both pass the check above: count again and take this one back out if it went over.
  if ((await claimedSeats(phone)) > d.total) {
    await sql.query(`delete from ${TABLE} where reference = $1 and status = 'free'`, [reference]);
    return res.status(409).json({ error: 'These seats were just booked for this number. Please check the seats again.' });
  }
  console.log(`ny27-manual donor pass ${reference} by ${user.email}: x${seats}`);
  const whatsapp = await sendTicket(reference, req);
  return res.status(200).json({ ok: true, pass: { reference, name, phone, seats, left: d.left - seats }, whatsapp });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const user = await A.currentUser(req);
    if (!user) return res.status(401).json({ error: 'Please sign in.' });
    if (!user.perms.includes('manual_bookings')) return res.status(403).json({ error: 'You do not have access to manual bookings.' });
    const sql = getSql();
    const mine = (r) => user.role === 'super' || String(r.booked_by_id) === String(user.id);

    if (req.method === 'GET' && req.query && req.query.donor !== undefined) {
      if (!R.mayBook(user)) return res.status(403).json({ error: R.CLOSED_STAFF });
      if (!sql) return res.status(500).json({ error: 'The database is not connected.' });
      const phone = String(req.query.donor).replace(/\D/g, '').slice(-10);
      if (!/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
      await ensure(sql);
      if ((await R.participants(sql)) >= R.EVENT_OPENS_AT) return res.status(403).json({ error: DONOR_FULL });
      const d = await donorLeft(phone);
      if (!d.left) return res.status(403).json({ error: noSeats(d) });
      return res.status(200).json(d);
    }

    if (req.method === 'GET') {
      let rows = [], used = new Set(), count = 0;
      if (sql) {
        await ensure(sql);
        count = await R.participants(sql);
        // Every repeat booking, whoever made it: a number gets only one.
        used = R.usedBy(await sql.query(`select phone, repeat_of from ${TABLE} where repeat_of is not null`));
        rows = user.role === 'super'
          ? await sql.query(`select * from ${TABLE} where page_source = 'manual' order by id desc limit 500`)
          : await sql.query(`select * from ${TABLE} where page_source = 'manual' and booked_by_id = $1 order by id desc limit 500`, [String(user.id)]);
      } else { rows = memory.filter(mine); count = memory.reduce((a, m) => a + (m.seats || 1), 0); }
      const eventOpen = count >= R.EVENT_OPENS_AT;
      return res.status(200).json({
        closedForMe: !R.mayBook(user),
        // From 1,000 participants Event Only is the only ticket; before that it is shown greyed out.
        eventOnly: eventOpen,
        tickets: Object.entries(TICKETS).filter(([key]) => MANUAL_TICKETS.includes(key) && (!eventOpen || key === 'nyc')).map(([key, t]) => ({ key, title: key === 'nyc' ? 'Event Only' : t.title.replace(/^Welcome 2027 — /, ''), price: priceOf(key), ...(key === 'nyc' && !eventOpen ? { closed: true } : {}) })),
        eventOpensAt: R.EVENT_OPENS_AT,
        repeatPrice: R.REPEAT_PRICE,
        modes: MODES,
        bookings: rows.map((r) => ({ ...out(r), repeat_ok: eventOpen && R.mayBook(user) && R.mayRepeat(r, used) })),
        scope: user.role === 'super' ? 'all' : 'mine',
      });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
    if (!R.mayBook(user)) return res.status(403).json({ error: R.CLOSED_STAFF });
    const b = req.body && typeof req.body === 'object' ? req.body : {};

    if (sql) await ensure(sql);
    const eventOpen = (sql ? await R.participants(sql) : memory.reduce((a, m) => a + (m.seats || 1), 0)) >= R.EVENT_OPENS_AT;
    if (b.donorPass) {
      if (eventOpen) return res.status(403).json({ error: DONOR_FULL });
      return await donorPass(req, res, sql, user, b);
    }
    const wantsEvent = b.repeatOf !== undefined || b.ticket === 'nyc';
    if (wantsEvent && !eventOpen) return res.status(403).json({ error: R.CLOSED });
    if (!wantsEvent && eventOpen) return res.status(403).json({ error: `Only Event Only (₹${R.EVENT_PRICE}, without dinner) is available now.` });

    // Repeat booking: the name and number come from the earlier Event Only booking, never from the screen.
    let repeat = null;
    if (b.repeatOf !== undefined) {
      if (sql) {
        await ensure(sql);
        [repeat] = await sql.query(
          `select reference, name, phone, email, status, scheme_id, amount, seats, repeat_of from ${TABLE} where reference = $1`,
          [clean(b.repeatOf, 40)]);
      }
      if (!repeat || !R.atOldPrice(repeat)) return res.status(400).json({ error: 'Repeat booking is only for an Event Only ticket booked at ₹199.' });
      const had = await sql.query(`select reference from ${TABLE} where repeat_phone = $1 limit 1`, [R.digits(repeat.phone)]);
      if (had.length) return res.status(409).json({ error: `${ALREADY} (${had[0].reference})` });
      b.ticket = 'nyc'; b.name = repeat.name; b.phone = repeat.phone; b.email = repeat.email || '';
    }

    const ticket = MANUAL_TICKETS.includes(b.ticket) ? TICKETS[b.ticket] : null;
    if (!ticket) return res.status(400).json({ error: 'Please choose a ticket.' });
    const name = clean(b.name, 80);
    if (name.length < 2 || hasLink(name)) return res.status(400).json({ error: 'Please enter the booker’s full name.' });
    const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
    if (!/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
    const email = clean(b.email, 120);
    if (email && !isEmail(email)) return res.status(400).json({ error: 'That email address does not look right.' });
    const seats = Math.floor(Number(b.seats));
    if (!Number.isFinite(seats) || seats < 1 || seats > 10) return res.status(400).json({ error: 'People must be between 1 and 10.' });
    const mode = MODES.includes(b.mode) ? b.mode : null;
    if (!mode) return res.status(400).json({ error: 'Please choose how the payment was received.' });
    // UPI money is not handed over by hand, so the transaction ID is the proof: it is required.
    const note = mode === 'UPI' ? String(b.note ?? '').replace(/\s+/g, '').slice(0, 120) : clean(b.note, 120);
    if (mode === 'UPI' && !/^(?=.*\d)[A-Za-z0-9]{8,35}$/.test(note)) return res.status(400).json({ error: 'Please enter the UPI transaction ID.' });
    if (hasLink(note)) return res.status(400).json({ error: 'The payment note cannot contain a link.' });
    const names = (Array.isArray(b.participants) ? b.participants : []).slice(0, seats).map((n) => clean(n, 80)).filter((n) => n && !hasLink(n));
    const participants = names.length ? names.join('; ') : name;
    const price = (repeat ? R.REPEAT_PRICE : priceOf(b.ticket)) * seats;
    // What the staff member says they collected: the price or more, never less. It is what they must hand over, so it is what is saved.
    // (A page opened before this was added sends nothing.)
    const amount = b.collected === undefined ? price : Number(b.collected);
    if (!Number.isInteger(amount) || amount < price) return res.status(400).json({ error: `Please collect at least ₹${price}.` });
    if (amount > 1000000) return res.status(400).json({ error: 'That amount looks too big. Please check it.' });

    if (A.throttled(`manual:${user.id}`, 60, 3600000)) return res.status(429).json({ error: 'Too many bookings in a short time. Please wait a little.' });

    const reference = `NY-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    const row = {
      festival: FESTIVAL, ticket: ticket.title, scheme_id: ticket.scheme_id, name, phone, email: email || null, amount, seats, participants,
      reference, status: 'paid', receipt_id: `MANUAL-${reference.slice(3)}`, page_source: 'manual', payment_mode: mode, payment_note: note || null,
      booked_by: user.name, booked_by_id: String(user.id), repeat_of: repeat ? repeat.reference : null, created_at: new Date().toISOString(),
    };

    if (sql) {
      await ensure(sql);
      // Same booker, same ticket, same people by this staff member in the last 2 minutes = a double tap.
      const dup = await sql.query(
        `select reference from ${TABLE} where page_source = 'manual' and booked_by_id = $1 and phone = $2 and ticket = $3 and seats = $4
         and created_at > now() - interval '2 minutes' limit 1`, [row.booked_by_id, phone, ticket.title, seats]);
      if (dup.length) return res.status(409).json({ error: `This looks like a double tap: ${dup[0].reference} was just saved for the same number. Check the list below.` });
      await sql.query(
        `insert into ${TABLE} (festival, ticket, scheme_id, name, phone, email, amount, seats, participants, reference, status, receipt_id,
           paid_at, page_source, payment_mode, payment_note, booked_by, booked_by_id, repeat_of, repeat_phone)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'paid',$11, now(),'manual',$12,$13,$14,$15,$16,$17)`,
        [row.festival, row.ticket, row.scheme_id, name, phone, row.email, amount, seats, participants, reference, row.receipt_id, mode, row.payment_note, user.name, row.booked_by_id, row.repeat_of, repeat ? phone : null]);
    } else {
      if (memory.some((m) => m.booked_by_id === row.booked_by_id && m.phone === phone && m.ticket === row.ticket && m.seats === seats && Date.now() - new Date(m.created_at) < 120000)) {
        return res.status(409).json({ error: 'This looks like a double tap. Check the list below.' });
      }
      memory.unshift(row);
    }
    console.log(`ny27-manual ${reference} by ${user.email}: ${ticket.title} x${seats} = ${amount}`);
    const whatsapp = await sendTicket(reference, req);
    return res.status(200).json({ ok: true, booking: out(row), whatsapp });
  } catch (err) {
    if (/ny27_one_repeat|repeat_phone/i.test(err.message) && /duplicate|unique/i.test(err.message)) return res.status(409).json({ error: ALREADY });
    console.error('ny27-manual error:', err.message);
    return res.status(500).json({ error: 'Could not save the booking. Please try again.' });
  }
};
