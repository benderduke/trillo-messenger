// Service worker: rende l'app installabile e apribile anche con rete instabile.
const CACHE = 'trillo-v3';
const SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/crypto.js', '/vendor/noble-pq.js', '/db.js', '/peer.js', '/sounds.js', '/icon.svg', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest', '/meet.html', '/meet.js', '/meet.css'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});
// Rete prima, cache come riserva. Le API non vengono mai messe in cache.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname === '/ws') return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('/index.html')))
  );
});
