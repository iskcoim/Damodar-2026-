// Automatic ticket confirmation on WhatsApp: as soon as a booking is confirmed, we hand it to the ISKCON IT
// team's API, which sends the approved template with the guest's QR picture. Switched off until
// NY27_WHATSAPP_API_URL and NY27_WHATSAPP_API_KEY are set, so nothing is sent (and the database is not
// touched) before then.
//
// Request:  POST <url>, header x-api-key, JSON { reference, mobile, name, ticket, people, qr_image_url, ticket_url, resend }
// Reply:    { success: true, message_id } or { success: false, error }. Their API does not send a reference twice,
//           except when resend is true (staff pressed "Send ticket").
//
// Each booking is sent once: the row is claimed before sending, and released again only if the send fails.
// A failed send is tried again when the booking or the staff console is next opened, up to MAX_TRIES.
const D = require('./ny27-db');
const Log = require('./ny27-log');

const MAX_TRIES = 3;
// Bookings confirmed before this are never messaged, so switching this on does not message old bookings.
const DEFAULT_SINCE = '2026-12-26T00:00:00+05:30';

const config = () => {
  const { NY27_WHATSAPP_API_URL: url, NY27_WHATSAPP_API_KEY: key } = process.env;
  if (!url || !key) return null;
  return { url, key, since: process.env.WHATSAPP_SINCE || DEFAULT_SINCE };
};

/** The IT team's API wants Indian numbers as 10 digits, without 91. Other numbers keep their country code. */
function toWhatsApp(phone) {
  const d = String(phone || '').replace(/\D/g, '').replace(/^0+/, '');
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  return d.length >= 10 && d.length <= 15 ? d : null;
}

// WhatsApp refuses new lines, tabs and long runs of spaces inside a template value.
const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || '-';

function payload(row, base, resend) {
  const ref = encodeURIComponent(row.reference);
  return {
    reference: row.reference,
    mobile: toWhatsApp(row.phone),
    name: clean(row.name),
    ticket: clean(D.kindLabel(row.ticket)),
    people: Number(row.seats) || 1,
    qr_image_url: `${base}/api/newyear2027-ticket?ref=${ref}&qr=1&wide=1`,
    ticket_url: `${base}/newyear2027/ticket?ref=${ref}`,
    resend: Boolean(resend),
  };
}

async function post(url, key, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success !== true) throw new Error(String(data.error || `the WhatsApp API replied ${res.status}`));
  return data;
}

/**
 * A voucher or volunteer pass to one person. The same message as a booking, so no new template is needed.
 * Never throws. Returns { ok, error }.
 */
async function sendPass(req, pass, { resend = false } = {}) {
  const cfg = config();
  if (!cfg) return { ok: false, error: 'WhatsApp is not connected' };
  try {
    const row = { reference: pass.reference, phone: pass.phone, name: pass.name, ticket: pass.ticket, seats: pass.people };
    if (!toWhatsApp(row.phone)) throw new Error('no usable mobile number');
    await post(cfg.url, cfg.key, payload(row, D.siteBase(req), resend));
    return { ok: true };
  } catch (err) {
    console.error(`ny27-whatsapp pass ${pass.reference} failed:`, err.message);
    return { ok: false, error: err.message };
  }
}

// Follow-up to someone who did not finish booking. Needs its own API from the IT team (and its own approved
// template); until NY27_WHATSAPP_FOLLOWUP_URL is set, staff send it by hand from the Leads page.
const followupConfig = () => {
  const { NY27_WHATSAPP_FOLLOWUP_URL: url, NY27_WHATSAPP_API_KEY: key } = process.env;
  return url && key ? { url, key } : null;
};

/** Returns { result: 'sent' | 'failed' | 'off', line }. */
async function sendFollowup(row, req, { resend = false, by = null } = {}) {
  const cfg = followupConfig();
  const sql = D.getSql();
  if (!cfg || !sql) return { result: 'off', line: null };
  let error = null;
  try {
    const mobile = toWhatsApp(row.phone);
    if (!mobile) throw new Error('no usable mobile number');
    await post(cfg.url, cfg.key, { reference: row.reference, mobile, name: clean(row.name), image_url: `${D.siteBase(req)}/newyear/new-year-promo-poster.jpg`, resend: Boolean(resend) });
  } catch (err) {
    console.error(`ny27-whatsapp follow-up ${row.reference} failed:`, err.message);
    error = err.message;
  }
  const line = await Log.add(sql, row.reference, { kind: 'followup', how: 'button', ok: !error, error, by });
  return { result: error ? 'failed' : 'sent', line };
}

let ready = null;
async function ensureColumns(sql) {
  ready = ready || sql.query(`alter table ${D.TABLE} add column if not exists ticket_sent_at timestamptz,
    add column if not exists ticket_msg_id text, add column if not exists ticket_send_error text,
    add column if not exists ticket_send_tries int`)
    .catch((e) => { ready = null; throw e; });
  await ready;
}

/**
 * Sends the ticket for this booking if it is confirmed and has not been sent yet.
 * Never throws: a WhatsApp problem must not break a booking or a payment check.
 * Returns 'sent', 'already', 'failed' or 'off'.
 */
async function sendTicket(reference, req, { resend = false, by = null, onLog } = {}) {
  const cfg = config();
  const sql = D.getSql();
  if (!cfg || !sql) return 'off';
  let claimed = false, attempted = false;
  const note = async (ok, error) => {
    const line = await Log.add(sql, reference, { kind: 'ticket', how: resend ? 'button' : 'auto', ok, error, by });
    if (onLog && line) onLog(line);
  };
  try {
    await ensureColumns(sql);
    // A resend is a person's choice: no once-only claim, no start date, no limit on tries.
    const [row] = resend ? await sql.query(`select * from ${D.TABLE} where reference = $1 and status in ('paid', 'free')`, [reference]) : await sql.query(
      `update ${D.TABLE} set ticket_sent_at = now(), ticket_send_tries = coalesce(ticket_send_tries, 0) + 1
       where reference = $1 and status in ('paid', 'free') and ticket_sent_at is null
         and coalesce(ticket_send_tries, 0) < $2 and coalesce(paid_at, created_at) >= $3 returning *`,
      [reference, MAX_TRIES, cfg.since]);
    if (!row) return 'already';
    claimed = !resend;
    attempted = true;
    if (!toWhatsApp(row.phone)) throw new Error('no usable mobile number');
    const data = await post(cfg.url, cfg.key, payload(row, D.siteBase(req), resend));
    await sql.query(`update ${D.TABLE} set ticket_msg_id = $1, ticket_send_error = null, ticket_sent_at = now() where reference = $2`, [String(data.message_id || '') || null, reference])
      .catch((e) => console.error(`ny27-whatsapp ${reference} sent but not noted:`, e.message));
    await note(true);
    return 'sent';
  } catch (err) {
    console.error(`ny27-whatsapp ${reference} failed:`, err.message);
    if (attempted) await note(false, err.message);
    // Release the claim so it can be tried again.
    if (claimed) {
      await sql.query(`update ${D.TABLE} set ticket_sent_at = null, ticket_send_error = $1 where reference = $2`, [String(err.message).slice(0, 300), reference])
        .catch(() => {});
    }
    return 'failed';
  }
}

/** Tries again the messages that failed earlier (a few at a time, together, so the caller is not held up). */
async function retryFailed(req) {
  const cfg = config();
  const sql = D.getSql();
  if (!cfg || !sql) return;
  try {
    await ensureColumns(sql);
    const rows = await sql.query(
      `select reference from ${D.TABLE} where ticket_send_error is not null and ticket_sent_at is null
         and ticket_send_tries < $1 and status in ('paid', 'free') limit 5`, [MAX_TRIES]);
    await Promise.all(rows.map((r) => sendTicket(r.reference, req)));
  } catch (err) {
    console.error('ny27-whatsapp retry:', err.message);
  }
}

module.exports = { sendPass, sendTicket, sendFollowup, retryFailed, enabled: () => Boolean(config()), followupEnabled: () => Boolean(followupConfig()) };
