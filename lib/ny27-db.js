// Shared database helpers for the Welcome 2027 ticket / check-in features.
const { neon } = require('@neondatabase/serverless');

const TABLE = 'newyear2027_registrations';
const getSql = () => (process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null);

// Check-in columns. A booking can enter in parts: entered_count is how many of its people are inside so far.
let ready = null;
async function ensureCheckinColumns(sql) {
  ready = ready || sql.query(`alter table ${TABLE} add column if not exists checked_in_at timestamptz,
    add column if not exists checked_in_by text, add column if not exists checked_in_by_id text,
    add column if not exists entered_count integer`)
    .catch((e) => { ready = null; throw e; });
  await ready;
}

const siteBase = (req) => (process.env.SITE_URL
  || (process.env.VERCEL ? 'https://events.iskconcoimbatore.com' : `http://${req.headers.host || 'localhost:3000'}`)).replace(/\/$/, '');
const kindLabel = (title) => String(title || '').replace(/^Welcome 2027 — /, '');

// How many people of a booking are inside. A check-in saved without a number (before entry in parts) means all of them.
const entered = (r) => (!r.checked_in_at ? 0 : Math.min(Number(r.seats) || 1, Number(r.entered_count) || Number(r.seats) || 1));

module.exports = { TABLE, getSql, ensureCheckinColumns, siteBase, kindLabel, entered };
