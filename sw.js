/*
 * Keeps the app's own files on the phone, so it opens at camp with no signal.
 * Network first: when there is signal the phone always gets the latest version.
 * Calls to the Google Sheet are not touched here.
 */
const CACHE = 'wwsc-qm-v29';
const FILES = ['./', './index.html', './loader.js', './app.js', './rules.js', './config.js', './jsQR.js', './qrcode.min.js', './xlsx.mini.min.js', './manifest.webmanifest', './logo-32.png', './logo-64.png', './logo-192.png', './logo-512.png', './icon-maskable-512.png', './apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request).then(res => {
      // Only good answers replace the saved copy, so a failed deploy can't break the app offline.
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('./index.html')))
  );
});
