// Welcome 2027 — counts unique visitors ("Total views") for the staff console.
// The booking pages send one small ping per browser session with an anonymous random id kept in that browser.
// The same person can come back any number of times and is still ONE row here. No name, phone or IP is stored.
const { neon } = require('@neondatabase/serverless');
const A = require('../lib/ny27-auth');

const TABLE = 'newyear2027_visits';
const VID = /^[A-Za-z0-9_-]{16,64}$/;
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|headless|lighthouse/i;

const getSql = () => (process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null);
let ready = null;
async function ensure(sql) {
  ready = ready || sql.query(`create table if not exists ${TABLE} (
    visitor_id text primary key, first_seen timestamptz not null default now(), last_seen timestamptz not null default now(),
    visits integer not null default 1, first_page text, last_page text)`).catch((e) => { ready = null; throw e; });
  await ready;
}

// Used by the console: { count, since } (count = different people, not page loads).
async function stats() {
  const sql = getSql();
  if (!sql) return { count: 0, since: null };
  try {
    await ensure(sql);
    const r = (await sql.query(`select count(*)::int as n, min(first_seen) as since from ${TABLE}`))[0] || {};
    return { count: r.n || 0, since: r.since || null };
  } catch (err) {
    console.error('ny27-visit stats:', err.message);
    return { count: 0, since: null };
  }
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();
  try {
    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
    b = b || {};
    if (/^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(String(req.headers.host || ''))) return res.status(204).end(); // local testing is never counted
    const vid = String(b.vid || '');
    const page = String(b.page || '').slice(0, 60).replace(/[^\w/\-?=&.]/g, '');
    if (!VID.test(vid) || BOT.test(String(req.headers['user-agent'] || ''))) return res.status(204).end();
    if (A.throttled(`visit:${A.clientIp(req)}`, 60, 3600000)) return res.status(204).end();
    const sql = getSql();
    if (sql) {
      await ensure(sql);
      await sql.query(
        `insert into ${TABLE} (visitor_id, first_page, last_page) values ($1, $2, $2)
         on conflict (visitor_id) do update set last_seen = now(), visits = ${TABLE}.visits + 1, last_page = excluded.last_page`,
        [vid, page || null],
      );
    }
    return res.status(204).end();
  } catch (err) {
    console.error('ny27-visit error:', err.message);
    return res.status(204).end(); // never break a booking page over analytics
  }
}

module.exports = handler;
module.exports.stats = stats;
