// Welcome 2027 — console data endpoint (used only by /newyear2027/admin).
// Same data as newyear2027-admin.js, but unpaid orders are re-checked against the
// payment gateway and the answer is SAVED, so the database stops lagging behind.
const { neon } = require('@neondatabase/serverless');
const Repeat = require('../lib/ny27-repeat');
const { sendTicket, retryFailed, enabled: whatsappEnabled, followupEnabled } = require('../lib/ny27-whatsapp');
const Log = require('../lib/ny27-log');
const Passes = require('../lib/ny27-passes');
// Vercel's free plan allows 12 functions per project, so these six share this one (see the rewrites in vercel.json).
const SUB = { checkin: require('../lib/ny27-checkin'), ticket: require('../lib/ny27-ticket'), send: require('../lib/ny27-send'), sync: require('../lib/ny27-sync'), accounts: require('../lib/ny27-accounts'), passes: Passes };
const A = require('../lib/ny27-auth');
const visits = require('./newyear2027-visit');

const TABLE = 'newyear2027_registrations';
const GATEWAY_URL = (process.env.KCM_PAYMENT_GATEWAY_URL || 'https://iskconcoimbatore.com/api/kcm-payment-gateway').replace(/\/$/, '');
const BATCH = 8;

async function checkGateway(row) {
  const res = await fetch(`${GATEWAY_URL}/checkout/sessions/${encodeURIComponent(row.session_id)}`, {
    headers: { Authorization: `Bearer ${process.env.KCM_PAYMENT_GATEWAY_SECRET}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const s = await res.json();
  return s.success === false ? null : s;
}

// Re-check every unpaid order that has a payment session; save any change.
async function syncRows(rows, save) {
  const todo = rows.filter((r) => (r.status === 'created' || r.status === 'failed') && r.session_id);
  const changed = new Map();
  for (let i = 0; i < todo.length; i += BATCH) {
    await Promise.all(todo.slice(i, i + BATCH).map(async (row) => {
      try {
        const s = await checkGateway(row);
        if (!s || !s.status || s.status === row.status) return;
        const fields = { status: s.status, receipt_id: s.receipt_id || null, payment_id: s.payment_id || null, paid_at: s.paid_at || null, failure_reason: s.failure_reason || null };
        await save(row.reference, fields);
        changed.set(row.reference, fields);
      } catch (err) {
        console.error(`ny27-console sync ${row.reference}:`, err.message);
      }
    }));
  }
  return { rows: rows.map((r) => (changed.has(r.reference) ? { ...r, ...changed.get(r.reference) } : r)), updated: changed.size };
}

// Ticket name to kind, the same grouping the console page uses.
const ticketKind = (t) => (/elite/i.test(t) ? 'Elite' : /reserved/i.test(t) ? 'Reserved Seat' : /premium|special/i.test(t) ? 'Special' : /standard|dinner/i.test(t) ? 'Standard' : 'Event-Only');

// Total collected split by how it came in: online payments by ticket, manual bookings by ticket and by cash or UPI.
function accountsOf(paid) {
  const online = {}, manual = {}, manualTickets = {};
  const add = (side, key, r) => { side[key] = (side[key] || 0) + (Number(r.amount) || 0); };
  paid.forEach((r) => {
    if (r.page_source !== 'manual') return add(online, ticketKind(r.ticket || ''), r);
    add(manualTickets, ticketKind(r.ticket || ''), r);
    add(manual, r.payment_mode || 'Other', r);
  });
  return { online, manual, manualTickets };
}

// What each section is allowed to see. Anything not permitted is never sent to the browser.
const { TICKETS } = require('./newyear2027');
const PUBLIC = ['name', 'phone', 'email', 'ticket', 'seats', 'participants', 'reference', 'status', 'receipt_id', 'created_at', 'page_source', 'utm_source', 'utm_term', 'utm_content', 'checked_in_at', 'checked_in_by', 'entered_count', 'logs'];
const pick = (r, withAmount, extra = []) => {
  const o = {};
  [...PUBLIC, ...extra].forEach((k) => { o[k] = r[k] ?? null; });
  if (withAmount) o.amount = r.amount;
  return o;
};

function shape(rows, perms, eventOpen) {
  const has = (p) => perms.includes(p);
  const paid = rows.filter((r) => r.status === 'paid');
  const free = rows.filter((r) => r.status === 'free');
  const out = {};
  // repeat_ok: may be booked again at the repeat price (see lib/ny27-repeat).
  const used = Repeat.usedBy(rows);
  // before_rise: paid under ₹599 a person, so a Standard ticket booked at the old ₹499. Worked out here because not everyone is sent amounts.
  if (has('conversions')) out.conversions = paid.map((r) => ({ ...pick(r, has('collected')), repeat_ok: eventOpen && Repeat.mayRepeat(r, used), before_rise: Number(r.amount) < TICKETS.nyd.price * (Number(r.seats) || 1) }));
  if (has('free_passes')) out.freePasses = free.map((r) => ({ ...pick(r, false), booked_by: r.booked_by_id ? A.staffName(r.booked_by_id, r.booked_by) : null }));
  if (has('collected')) {
    out.collected = paid.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    out.accounts = accountsOf(paid);
  }
  if (has('leads')) {
    const done = new Set([...paid, ...free].map((r) => String(r.phone)));
    const by = new Map();
    rows.forEach((r) => {
      if (r.status === 'paid' || r.status === 'free' || done.has(String(r.phone))) return;
      const cur = by.get(String(r.phone));
      const sent = (r.logs || []).filter((l) => l.kind === 'followup');
      if (!cur) by.set(String(r.phone), { latest: r, attempts: 1, sent });
      else { cur.attempts++; cur.sent = cur.sent.concat(sent); if (new Date(r.created_at) > new Date(cur.latest.created_at)) cur.latest = r; }
    });
    out.leads = [...by.values()].sort((a, b) => new Date(b.latest.created_at) - new Date(a.latest.created_at))
      .map((o) => ({ latest: { ...pick(o.latest, true, ['failure_reason']), logs: o.sent.sort((a, b) => new Date(b.at) - new Date(a.at)) }, attempts: o.attempts }));
    if (has('conversions')) out.convertedPeople = new Set(paid.map((r) => String(r.phone))).size;
  }
  return out;
}

module.exports = async function handler(req, res) {
  const sub = req.query && SUB[req.query.do];
  if (sub) return sub(req, res);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.' });
  const user = await A.currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  if (!user.perms.length) return res.status(200).json({ user, hasDb: true });

  const sql = process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null;
  if (!sql) return res.status(200).json({ user, hasDb: false });

  try {
    let rows;
    try {
      rows = await sql.query(`select * from ${TABLE} order by id desc limit 1000`);
    } catch (err) {
      if (/relation.*does not exist|undefined_table/i.test(err.message)) rows = [];
      else throw err;
    }

    const withLogs = async (list) => { const map = await Log.byReference(sql); return list.map((r) => ({ ...r, logs: Log.forRow(r, map) })); };

    // Voucher passes live in their own table; only the admitted ones are needed here, for Entered Gate.
    const passEntries = await Passes.gateRows(sql, user.perms);
    // Voucher money is sent apart from `collected`; the console shows it on its own card and adds it into Total collected.
    const voucherMoney = user.perms.includes('collected') ? await Passes.collectedTotal(sql) : undefined;
    // Voucher people count as participants, so the dashboard needs their number.
    const vouchers = user.perms.includes('conversions') ? await Repeat.voucherCount(sql) : null;
    // The "Book repeat" button shows only once Event Only is open.
    const eventOpen = Repeat.mayBook(user) && rows.length > 0 && (await Repeat.participants(sql)) >= Repeat.EVENT_OPENS_AT;

    // light=1: the booking tables asking every few seconds who has entered. Only reads the database.
    if (req.query && req.query.light !== undefined) return res.status(200).json({ ...shape(await withLogs(rows), user.perms, eventOpen), passEntries, vouchers, voucherMoney });

    let note, updated = 0;
    if (!process.env.KCM_PAYMENT_GATEWAY_SECRET) {
      note = 'Payment gateway key not set here, so unpaid orders were not re-checked.';
    } else {
      // Only ever move an order forward from unpaid; a paid order is never touched.
      const save = async (reference, f) => {
        await sql.query(
          `update ${TABLE} set status = $1, receipt_id = $2, payment_id = $3, paid_at = $4, failure_reason = $5
           where reference = $6 and status in ('created', 'failed')`,
          [f.status, f.receipt_id, f.payment_id, f.paid_at, f.failure_reason, reference],
        );
        if (f.status === 'paid') await sendTicket(reference, req);
      };
      ({ rows, updated } = await syncRows(rows, save));
    }
    await retryFailed(req); // WhatsApp messages that did not go the first time
    const out = shape(await withLogs(rows), user.perms, eventOpen);
    if (out.accounts) out.accounts.departments = await Passes.departmentTotals(sql);
    // Total views = different people who opened the booking pages (one person = 1, however often they return).
    if (user.perms.includes('conversions')) out.views = await visits.stats();
    return res.status(200).json({ user, hasDb: true, synced: updated, syncSkipped: note, whatsappOn: whatsappEnabled(), followupOn: followupEnabled(), bookingsClosed: Repeat.BOOKINGS_CLOSED, passEntries, vouchers, voucherMoney, ...out });
  } catch (err) {
    console.error('ny27-console error:', err.message);
    return res.status(500).json({ error: 'Could not load records.' });
  }
};
module.exports.syncRows = syncRows;
module.exports.shape = shape;
