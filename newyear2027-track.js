/* Welcome 2027 — anonymous visit counter.
   Keeps a random id in this browser and pings once per browser session, so one person
   is counted once no matter how many times they come back. Stores no personal data. */
(function () {
  try {
    // Testing on a developer's own computer must never count as a real visitor.
    if (/^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(location.hostname) || /\.local$/.test(location.hostname)) return;
    var KEY = 'ny27_vid', vid = '';
    try { vid = localStorage.getItem(KEY) || ''; } catch (e) {}
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(vid)) {
      var a = new Uint8Array(18);
      (window.crypto || window.msCrypto).getRandomValues(a);
      vid = btoa(String.fromCharCode.apply(null, a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
      try { localStorage.setItem(KEY, vid); } catch (e) {}
    }
    try { if (sessionStorage.getItem('ny27_pinged')) return; sessionStorage.setItem('ny27_pinged', '1'); } catch (e) {}
    var body = JSON.stringify({ vid: vid, page: location.pathname });
    if (navigator.sendBeacon) { if (navigator.sendBeacon('/api/newyear2027-visit', new Blob([body], { type: 'text/plain' }))) return; }
    fetch('/api/newyear2027-visit', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: body, keepalive: true });
  } catch (e) { /* analytics must never break the page */ }
})();
