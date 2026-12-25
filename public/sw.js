// Service worker di Trillo: rende l'app installabile, la apre anche con rete instabile
// e mostra le notifiche push (messaggi, trilli, chiamate) quando l'app non e' in primo piano.
const CACHE = 'trillo-v7';
const BASE = new URL('./', self.registration.scope).pathname; // "/" oppure "/trillo/"
const SHELL = ['', 'index.html', 'styles.css', 'app.js', 'crypto.js', 'vendor/noble-pq.js', 'db.js', 'peer.js', 'sounds.js', 'wakelock.js', 'whiteboard.js',
  'icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-192.png', 'icon-maskable-512.png', 'icon-180.png', 'badge-72.png',
  'manifest.webmanifest', 'meet.html', 'meet.js', 'meet.css', 'legal.html'].map((p) => BASE + p);

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

// Rete prima, cache come riserva. API e WebSocket non passano mai dalla cache.
// Un server spento spesso non rifiuta la connessione: la lascia appesa. Dopo NET_TIMEOUT
// si usa la copia locale, e per DOWN_FOR anche per i file successivi: l'app si apre subito
// e con file tutti della stessa versione, senza aspettare di nuovo per ognuno.
const NET_TIMEOUT = 4000;
const DOWN_FOR = 15000;
let downUntil = 0;

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || !url.pathname.startsWith(BASE)) return;
  if (url.pathname.startsWith(BASE + 'api/') || url.pathname === BASE + 'ws') return;
  e.respondWith(respond(e.request, url));
});

async function respond(request, url) {
  const fromCache = async () =>
    (await caches.match(request, { ignoreSearch: true })) ||
    (request.mode === 'navigate' ? caches.match(BASE + (url.pathname.endsWith('meet.html') ? 'meet.html' : 'index.html')) : undefined);
  if (Date.now() < downUntil) {
    const hit = await fromCache();
    if (hit) return hit;
  }
  const net = fetch(request).catch(() => null);
  let timer;
  let res = await Promise.race([net, new Promise((r) => (timer = setTimeout(r, NET_TIMEOUT, null)))]);
  clearTimeout(timer);
  // 502-504: nginx risponde ma Trillo e' fermo
  if (!res || (res.status >= 502 && res.status <= 504)) {
    const hit = await fromCache();
    if (hit) {
      downUntil = Date.now() + DOWN_FOR;
      return hit;
    }
    res = await net; // niente copia locale: meglio aspettare la rete
    return res || Response.error();
  }
  if (res.ok && res.type === 'basic') {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => {});
  }
  return res;
}

// ------------------------------------------------------------------ notifiche push
const TEXT = {
  msg: 'ti ha scritto un messaggio',
  voice: '🎤 ti ha mandato un messaggio vocale',
  nudge: '📳 ti ha mandato un trillo!',
  meet: '👥 ti invita a una riunione',
  call: '📞 ti sta chiamando: apri Trillo per rispondere',
  video: '📹 videochiamata in arrivo: apri Trillo per rispondere',
};

self.addEventListener('push', (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {}
  const kind = TEXT[d.kind] ? d.kind : 'msg';
  const ringing = kind === 'call' || kind === 'video';
  const group = typeof d.group === 'string' && /^[A-Za-z0-9_-]{16,32}$/.test(d.group) ? d.group : null;
  e.waitUntil(
    (async () => {
      // se una finestra di Trillo e' gia' davanti agli occhi, ci pensa l'app
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (wins.some((w) => w.visibilityState === 'visible' && w.focused)) return;
      if (self.navigator.setAppBadge) self.navigator.setAppBadge().catch(() => {});
      let title = d.name || d.from || 'Trillo';
      let body = TEXT[kind];
      if (group) {
        // il nome del gruppo e' cifrato: il server non lo conosce, lo leggiamo dall'archivio locale
        title = '👪 ' + ((await groupName(d.to, group)) || 'Gruppo');
        body = `${d.name || d.from || 'Qualcuno'} ${kind === 'voice' ? 'ha mandato un messaggio vocale' : 'ha scritto'} nel gruppo`;
      }
      await self.registration.showNotification(title, {
        body,
        icon: BASE + 'icon-192.png',
        badge: BASE + 'badge-72.png',
        tag: group ? 'trillo-g-' + group : (ringing ? 'trillo-call-' : 'trillo-') + (d.from || ''),
        renotify: true,
        requireInteraction: ringing,
        vibrate: ringing ? [600, 300, 600, 300, 600, 300, 600] : kind === 'nudge' ? [100, 50, 100, 50, 200] : [120],
        timestamp: d.ts || Date.now(),
        data: { from: group ? 'g:' + group : d.from || '', kind },
      });
    })()
  );
});

// Nome di un gruppo dall'archivio IndexedDB del destinatario (chiave "convNames").
function groupName(user, gid) {
  if (typeof user !== 'string' || !/^[a-z0-9._-]{3,32}$/.test(user)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const r = indexedDB.open('trillo-' + user);
    r.onupgradeneeded = () => r.transaction.abort(); // archivio inesistente: non lo creiamo
    r.onerror = () => resolve(null);
    r.onsuccess = () => {
      const db = r.result;
      try {
        const g = db.transaction('kv').objectStore('kv').get('convNames');
        g.onsuccess = () => {
          db.close();
          const n = g.result && g.result['g:' + gid];
          resolve(typeof n === 'string' ? n.slice(0, 64) : null);
        };
        g.onerror = () => (db.close(), resolve(null));
      } catch {
        db.close();
        resolve(null);
      }
    };
  });
}

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const from = (e.notification.data && e.notification.data.from) || '';
  e.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const app = wins.find((w) => new URL(w.url).pathname.replace(/index\.html$/, '') === BASE);
      if (app) {
        await app.focus().catch(() => {});
        app.postMessage({ t: 'open-chat', user: from });
        return;
      }
      await self.clients.openWindow(BASE + (from ? '#chat=' + encodeURIComponent(from) : ''));
    })()
  );
});
