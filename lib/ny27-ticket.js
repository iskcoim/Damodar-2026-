// Welcome 2027 — the guest's ticket. GET ?ref=NY-… gives the ticket details; &qr=1 gives the entry QR code as a PNG.
// Only confirmed bookings (paid or free) have a ticket. No phone number or email is ever returned.
const QRCode = require('qrcode');
const { PNG } = require('pngjs');
const A = require('./ny27-auth');
const D = require('./ny27-db');
const P = require('./ny27-passes');

const REF = /^NY-[A-F0-9]{10}$/;

// WhatsApp crops a message's header picture to a wide 1.91:1 shape, which would cut a square QR code.
// This is the same code, centred on a wide card with plenty of white around it.
function wideQr(url) {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const W = 1146, H = 600, scale = Math.floor(500 / modules.size), side = scale * modules.size;
  const x0 = Math.floor((W - side) / 2), y0 = Math.floor((H - side) / 2);
  const png = new PNG({ width: W, height: H });
  const fill = (x, y, w, h, [r, g, b]) => {
    for (let j = y; j < y + h; j += 1) {
      for (let i = x; i < x + w; i += 1) { const p = (j * W + i) * 4; png.data[p] = r; png.data[p + 1] = g; png.data[p + 2] = b; png.data[p + 3] = 255; }
    }
  };
  const night = [22, 17, 43], gold = [217, 154, 30];
  fill(0, 0, W, H, [255, 255, 255]);
  fill(0, 0, 190, H, night); fill(W - 190, 0, 190, H, night);
  fill(190, 0, 12, H, gold); fill(W - 202, 0, 12, H, gold);
  for (let row = 0; row < modules.size; row += 1) {
    for (let col = 0; col < modules.size; col += 1) {
      if (modules.get(row, col)) fill(x0 + col * scale, y0 + row * scale, scale, scale, night);
    }
  }
  return PNG.sync.write(png);
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.' });
  try {
    const ref = String((req.query && req.query.ref) || '').trim().toUpperCase();
    if (!REF.test(ref)) return res.status(404).json({ error: 'Ticket not found.' });
    if (A.throttled(`ticket:${A.clientIp(req)}`, 300, 3600000)) return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    const sql = D.getSql();
    if (!sql) return res.status(503).json({ error: 'Tickets are not available here (no database).' });
    await D.ensureCheckinColumns(sql);
    const r = (await sql.query(
      `select reference, name, ticket, seats, participants, status, checked_in_at, entered_count from ${D.TABLE} where reference = $1 limit 1`, [ref]))[0]
      || (await P.find(sql, ref)); // a voucher or volunteer pass
    if (!r || !['paid', 'free', 'voucher', 'volunteer'].includes(r.status)) {
      return res.status(404).json({ error: 'Ticket not found, or the payment is not confirmed yet.' });
    }
    if (String(req.query.qr || '') === '1') {
      const url = `${D.siteBase(req)}/newyear2027/ticket?ref=${ref}`;
      const png = String(req.query.wide || '') === '1' ? wideQr(url)
        : await QRCode.toBuffer(url, { type: 'png', width: 640, margin: 2, errorCorrectionLevel: 'M', color: { dark: '#16112B', light: '#FFFFFF' } });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      if (String(req.query.download || '') === '1') res.setHeader('Content-Disposition', `attachment; filename="welcome-2027-ticket-${ref}.png"`);
      return res.status(200).send(png);
    }
    return res.status(200).json({
      reference: r.reference, name: r.name, ticket: D.kindLabel(r.ticket), seats: Number(r.seats) || 1,
      participants: r.participants || r.name, kind: r.group ? r.ticket.replace(/^Welcome 2027 — /, '') : r.status === 'free' ? 'Donor pass' : 'Paid',
      group: r.group || null, groupLabel: r.groupLabel || null,
      used: D.entered(r) >= (Number(r.seats) || 1), entered: D.entered(r), used_at: r.checked_in_at || null,
    });
  } catch (err) {
    console.error('ny27-ticket error:', err.message);
    return res.status(500).json({ error: 'Could not load the ticket. Please try again.' });
  }
};
