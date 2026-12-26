// Welcome 2027 — message log. Every WhatsApp message gets one line: sent automatically, sent again by staff,
// or opened in WhatsApp by staff to send by hand. Lines are only added, never changed.
const TABLE = 'newyear2027_messages';

let ready = null;
async function ensure(sql) {
  ready = ready || sql.query(`create table if not exists ${TABLE} (
    id bigint generated always as identity primary key, reference text not null, kind text not null, how text not null,
    ok boolean not null, error text, by_name text, at timestamptz not null default now())`)
    .catch((e) => { ready = null; throw e; });
  await ready;
}

const entry = (r) => ({ kind: r.kind, how: r.how, ok: r.ok, error: r.error || null, by: r.by_name || null, at: r.at });

/** kind: 'ticket' | 'followup'; how: 'auto' | 'button' | 'hand'. Never throws: the log must not break a send. */
async function add(sql, reference, { kind, how, ok, error = null, by = null }) {
  try {
    await ensure(sql);
    const [r] = await sql.query(`insert into ${TABLE} (reference, kind, how, ok, error, by_name) values ($1, $2, $3, $4, $5, $6) returning *`,
      [reference, kind, how, ok, error && String(error).slice(0, 300), by]);
    return entry(r);
  } catch (err) {
    console.error(`ny27-log ${reference}:`, err.message);
    return null;
  }
}

/** All lines, newest first, grouped by booking reference. */
async function byReference(sql) {
  const map = new Map();
  try {
    const rows = await sql.query(`select * from ${TABLE} order by id desc limit 5000`);
    rows.forEach((r) => { if (!map.has(r.reference)) map.set(r.reference, []); map.get(r.reference).push(entry(r)); });
  } catch (err) {
    if (!/does not exist|undefined_table/i.test(err.message)) console.error('ny27-log read:', err.message);
  }
  return map;
}

/** The lines for one booking. A ticket sent before the log existed is still shown, from the booking's own record. */
function forRow(row, map) {
  const list = map.get(row.reference) || [];
  if (row.ticket_sent_at && !list.some((e) => e.kind === 'ticket' && e.ok)) {
    return [...list, { kind: 'ticket', how: 'auto', ok: true, error: null, by: null, at: row.ticket_sent_at }];
  }
  return list;
}

module.exports = { add, byReference, forRow };
