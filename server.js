// Trillo Messenger - server minimale.
// Compiti: autenticazione, presenza, inviti, inoltro dei segnali WebRTC e
// coda temporanea di blob GIA' CIFRATI per chi e' offline.
// Il server non vede mai messaggi in chiaro e non conserva lo storico.
'use strict';

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const webpush = require('web-push');

const PORT = Number(process.env.PORT) || 8080;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'server.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_TTL = 30 * 24 * 3600 * 1000; // 30 giorni
const INVITE_TTL = 7 * 24 * 3600 * 1000; // 7 giorni
const QUEUE_TTL = 14 * 24 * 3600 * 1000; // i blob offline scadono dopo 14 giorni
const MAX_QUEUE_PER_USER = 500;
const MAX_WS_PAYLOAD = 4 * 1024 * 1024;
// Reverse proxy (nginx, Caddy) di cui accettiamo X-Real-IP e X-Forwarded-For
const TRUST_PROXY = new Set((process.env.TRUST_PROXY || '127.0.0.1,::1').split(',').map((s) => s.trim()).filter(Boolean));

// ---------------------------------------------------------------- persistenza
let db = { users: {}, sessions: {}, friendships: [], invites: {}, queue: {}, push: {} };
function load() {
  try {
    db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('Impossibile leggere i dati:', e.message);
  }
}
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE);
  }, 200);
}
load();

function cleanup() {
  const now = Date.now();
  for (const [t, s] of Object.entries(db.sessions)) if (s.expires < now) delete db.sessions[t];
  for (const [t, i] of Object.entries(db.invites)) if (i.expires < now) delete db.invites[t];
  for (const [u, q] of Object.entries(db.queue)) {
    db.queue[u] = q.filter((m) => m.ts + QUEUE_TTL > now);
    if (!db.queue[u].length) delete db.queue[u];
  }
  save();
}
setInterval(cleanup, 3600 * 1000).unref();
cleanup();

// ---------------------------------------------------------------- notifiche push
// Web Push (VAPID): le chiavi del server si generano al primo avvio e restano nel file dati.
// La notifica dice solo "chi" e "che cosa" (messaggio, trillo, chiamata): il contenuto
// resta cifrato end-to-end e lo si legge aprendo l'app.
if (!db.vapid) {
  db.vapid = webpush.generateVAPIDKeys();
  save();
}
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://github.com/benderduke/trillo-messenger', db.vapid.publicKey, db.vapid.privateKey);
const MAX_SUBS_PER_USER = 10;
const PUSH_KINDS = ['msg', 'nudge', 'voice', 'meet', 'call', 'video'];
const lastPush = new Map(); // "da>a:tipo" -> ora, per non tempestare di notifiche

function validSub(sub) {
  return (
    sub && typeof sub === 'object' && str(sub.endpoint, 1024) && /^https:\/\//.test(sub.endpoint) &&
    sub.keys && str(sub.keys.p256dh, 200) && str(sub.keys.auth, 100)
  );
}

// Manda la notifica solo se nessuna finestra dell'utente e' visibile in questo momento.
function pushIfAway(to, from, kind) {
  if (!PUSH_KINDS.includes(kind)) return false;
  const live = online.get(to);
  if (live && [...live.sockets].some((s) => !s.hidden)) return false;
  const subs = db.push[to];
  if (!subs || !subs.length) return false;
  const k = `${from}>${to}:${kind}`;
  const now = Date.now();
  if (kind !== 'call' && kind !== 'video' && now - (lastPush.get(k) || 0) < 2000) return true;
  lastPush.set(k, now);
  const payload = JSON.stringify({ kind, from, name: db.users[from] ? db.users[from].displayName : from, ts: now });
  const urgent = kind === 'call' || kind === 'video' || kind === 'nudge';
  for (const sub of subs.slice()) {
    webpush
      .sendNotification(sub, payload, { TTL: urgent ? 60 : 24 * 3600, urgency: urgent ? 'high' : 'normal', topic: kind === 'msg' ? 'm-' + crypto.createHash('sha256').update(from).digest('hex').slice(0, 20) : undefined })
      .catch((e) => {
        if (e.statusCode === 404 || e.statusCode === 410) {
          db.push[to] = (db.push[to] || []).filter((x) => x.endpoint !== sub.endpoint);
          if (!db.push[to].length) delete db.push[to];
          save();
        } else console.error('Push non riuscito:', e.statusCode || '', e.body || e.message);
      });
  }
  return true;
}

// ---------------------------------------------------------------- utilita'
const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;
const randomToken = (n = 24) => crypto.randomBytes(n).toString('base64url');
const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
const areFriends = (a, b) => db.friendships.includes(pairKey(a, b));
const friendsOf = (u) =>
  db.friendships
    .map((p) => p.split('|'))
    .filter(([a, b]) => a === u || b === u)
    .map(([a, b]) => (a === u ? b : a));

function hashAuth(authKey, salt) {
  return crypto.scryptSync(authKey, salt, 32).toString('base64');
}
function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function str(v, max) {
  return typeof v === 'string' && v.length > 0 && v.length <= max;
}
function validJwk(j) {
  return j && typeof j === 'object' && j.kty === 'EC' && j.crv === 'P-256' && str(j.x, 64) && str(j.y, 64) && !j.d;
}

// Dietro un reverse proxy il socket ha sempre l'indirizzo del proxy: quello del client sta
// in X-Real-IP (riscritto da nginx) oppure e' l'ULTIMO di X-Forwarded-For, aggiunto dal
// proxy: i precedenti li puo' inventare il client.
function clientIp(req) {
  const plain = (ip) => ip.trim().replace(/^::ffff:(?=\d+\.)/i, '');
  const peer = plain(req.socket.remoteAddress || '');
  if (!TRUST_PROXY.has(peer)) return peer;
  const fwd = plain(String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop()));
  return net.isIP(fwd) ? fwd : peer;
}

// Limite semplice ai tentativi di login per IP
const ATTEMPTS_WINDOW = 15 * 60 * 1000;
const attempts = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const a = (attempts.get(ip) || []).filter((t) => t > now - ATTEMPTS_WINDOW);
  a.push(now);
  attempts.set(ip, a);
  return a.length > 30;
}
setInterval(() => {
  const limit = Date.now() - ATTEMPTS_WINDOW;
  for (const [ip, a] of attempts) if (a[a.length - 1] <= limit) attempts.delete(ip);
}, ATTEMPTS_WINDOW).unref();

function publicProfile(u) {
  const user = db.users[u];
  const live = online.get(u);
  return {
    username: u,
    displayName: user.displayName,
    publicKey: user.publicKey,
    online: !!live && live.presence.status !== 'invisible',
    status: live && live.presence.status !== 'invisible' ? live.presence.status : 'offline',
    // app in background sul telefono: niente P2P, i messaggi passano dal server + notifica push
    bg: !!live && live.presence.status !== 'invisible' && [...live.sockets].every((s) => s.bg),
    psm: user.psm || '',
  };
}

// ---------------------------------------------------------------- HTTP
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};
const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' blob: ws: wss:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Permissions-Policy': 'camera=(self), microphone=(self)',
};

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function createSession(username) {
  const token = randomToken(32);
  db.sessions[token] = { username, expires: Date.now() + SESSION_TTL };
  save();
  return token;
}

async function handleApi(req, res, url) {
  const ip = clientIp(req);
  if (req.method === 'GET' && url.pathname === '/api/prelogin') {
    // Restituisce il sale con cui il client deriva la chiave di autenticazione.
    // Per utenti inesistenti restituiamo un sale deterministico, per non rivelare chi esiste.
    const u = String(url.searchParams.get('username') || '').toLowerCase();
    const user = db.users[u];
    const salt = user ? user.authSalt : crypto.createHmac('sha256', serverSecret()).update(u).digest('base64url').slice(0, 22);
    return sendJson(res, 200, { authSalt: salt });
  }
  if (req.method === 'GET' && url.pathname === '/api/config') {
    // Server STUN/TURN per WebRTC. Per reti restrittive impostare ICE_SERVERS
    // (JSON) con un proprio server TURN, es. coturn.
    let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
    if (process.env.ICE_SERVERS) {
      try {
        iceServers = JSON.parse(process.env.ICE_SERVERS);
      } catch {
        console.error('ICE_SERVERS non e\' JSON valido');
      }
    }
    return sendJson(res, 200, { iceServers });
  }
  if (req.method === 'GET' && url.pathname === '/api/push-key') return sendJson(res, 200, { key: db.vapid.publicKey });
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Metodo non consentito' });
  let body;
  try {
    body = await readBody(req);
  } catch {
    return sendJson(res, 400, { error: 'Richiesta non valida' });
  }

  if (url.pathname === '/api/register') {
    const username = String(body.username || '').toLowerCase();
    if (!USERNAME_RE.test(username)) return sendJson(res, 400, { error: 'Nome utente: 3-32 caratteri tra a-z, 0-9, punto, trattino, underscore' });
    if (db.users[username]) return sendJson(res, 409, { error: 'Nome utente già in uso' });
    if (!str(body.authKey, 200) || !str(body.authSalt, 64) || !str(body.displayName, 64) || !validJwk(body.publicKey))
      return sendJson(res, 400, { error: 'Dati mancanti' });
    const ek = body.encPrivateKey;
    if (!ek || !str(ek.salt, 64) || !str(ek.iv, 64) || !str(ek.data, 4096)) return sendJson(res, 400, { error: 'Chiave cifrata mancante' });
    const hashSalt = randomToken(16);
    db.users[username] = {
      displayName: body.displayName.trim(),
      authSalt: body.authSalt,
      hashSalt,
      authHash: hashAuth(body.authKey, hashSalt),
      publicKey: { kty: 'EC', crv: 'P-256', x: body.publicKey.x, y: body.publicKey.y },
      encPrivateKey: { salt: ek.salt, iv: ek.iv, data: ek.data },
      psm: '',
      created: Date.now(),
    };
    save();
    return sendJson(res, 200, { token: createSession(username), user: selfProfile(username) });
  }

  if (url.pathname === '/api/login') {
    if (rateLimited(ip)) return sendJson(res, 429, { error: 'Troppi tentativi, riprova più tardi' });
    const username = String(body.username || '').toLowerCase();
    const user = db.users[username];
    if (!user || !str(body.authKey, 200) || !safeEqual(hashAuth(body.authKey, user.hashSalt), user.authHash))
      return sendJson(res, 401, { error: 'Nome utente o password errati' });
    return sendJson(res, 200, { token: createSession(username), user: selfProfile(username) });
  }

  if (url.pathname === '/api/logout') {
    if (str(body.token, 100)) delete db.sessions[body.token];
    save();
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 404, { error: 'Non trovato' });
}

function selfProfile(u) {
  const user = db.users[u];
  return { username: u, displayName: user.displayName, publicKey: user.publicKey, encPrivateKey: user.encPrivateKey, psm: user.psm || '' };
}

let _secret;
function serverSecret() {
  if (!db.secret) {
    db.secret = randomToken(32);
    save();
  }
  return (_secret = _secret || db.secret);
}

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, SECURITY_HEADERS);
      return res.end('Non trovato');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      ...SECURITY_HEADERS,
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((e) => {
      console.error(e);
      sendJson(res, 500, { error: 'Errore interno' });
    });
  } else serveStatic(req, res, url);
});

// ---------------------------------------------------------------- WebSocket
const online = new Map(); // username -> { sockets:Set, presence }
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_WS_PAYLOAD });

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function sendTo(username, obj) {
  const live = online.get(username);
  if (!live) return false;
  for (const ws of live.sockets) send(ws, obj);
  return true;
}
function broadcastPresence(username) {
  const profile = publicProfile(username);
  for (const f of friendsOf(username)) sendTo(f, { t: 'presence', friend: profile });
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const session = db.sessions[url.searchParams.get('token')];
  if (url.searchParams.get('meet') === '1') {
    // Socket dedicato alle riunioni: l'accesso e' facoltativo (ospiti senza account)
    const ok = session && session.expires > Date.now() && db.users[session.username];
    return meetSocket(ws, ok ? session.username : null);
  }
  if (!session || session.expires < Date.now() || !db.users[session.username]) {
    send(ws, { t: 'auth-failed' });
    return ws.close(4001, 'auth');
  }
  const me = session.username;
  let live = online.get(me);
  const wasOnline = !!live;
  const wasBg = wasOnline && publicProfile(me).bg;
  if (!live) {
    live = { sockets: new Set(), presence: { status: 'online' } };
    online.set(me, live);
  }
  live.sockets.add(ws);
  ws.hidden = false; // la pagina e' visibile?
  ws.bg = false; // app in background sul telefono (dichiarato dal client)
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  send(ws, {
    t: 'state',
    me: { ...selfProfile(me), status: live.presence.status },
    friends: friendsOf(me).filter((f) => db.users[f]).map(publicProfile),
  });
  flushQueue(me);
  if (!wasOnline || wasBg) broadcastPresence(me);

  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    try {
      handle(ws, me, m);
    } catch (e) {
      console.error('Errore messaggio', e);
    }
  });

  ws.on('close', () => {
    const wasBg = publicProfile(me).bg;
    live.sockets.delete(ws);
    if (!live.sockets.size) {
      online.delete(me);
      broadcastPresence(me);
    } else if (publicProfile(me).bg !== wasBg) broadcastPresence(me);
  });
});

function flushQueue(u) {
  const q = db.queue[u];
  if (q && q.length) sendTo(u, { t: 'relay-batch', items: q });
}

const STATUSES = ['online', 'busy', 'away', 'invisible'];

function handle(ws, me, m) {
  switch (m.t) {
    case 'presence': {
      const live = online.get(me);
      if (STATUSES.includes(m.status)) live.presence.status = m.status;
      if (typeof m.psm === 'string') db.users[me].psm = m.psm.slice(0, 140);
      if (str(m.displayName, 64)) db.users[me].displayName = m.displayName.trim();
      save();
      broadcastPresence(me);
      for (const s of live.sockets) if (s !== ws) send(s, { t: 'self', me: { ...selfProfile(me), status: live.presence.status } });
      break;
    }
    case 'invite-create': {
      const token = randomToken(18);
      db.invites[token] = { from: me, expires: Date.now() + INVITE_TTL };
      save();
      send(ws, { t: 'invite-created', token, expires: db.invites[token].expires, reqId: m.reqId });
      break;
    }
    case 'invite-info': {
      const inv = db.invites[m.token];
      if (!inv || inv.expires < Date.now() || !db.users[inv.from])
        return send(ws, { t: 'invite-info', reqId: m.reqId, error: 'Invito non valido o scaduto' });
      send(ws, { t: 'invite-info', reqId: m.reqId, from: publicProfile(inv.from) });
      break;
    }
    case 'invite-accept': {
      const inv = db.invites[m.token];
      if (!inv || inv.expires < Date.now() || !db.users[inv.from])
        return send(ws, { t: 'invite-accepted', reqId: m.reqId, error: 'Invito non valido o scaduto' });
      if (inv.from === me) return send(ws, { t: 'invite-accepted', reqId: m.reqId, error: 'Non puoi accettare un tuo invito' });
      delete db.invites[m.token]; // monouso
      const key = pairKey(me, inv.from);
      if (!db.friendships.includes(key)) db.friendships.push(key);
      save();
      send(ws, { t: 'invite-accepted', reqId: m.reqId, friend: publicProfile(inv.from) });
      for (const s of online.get(me).sockets) if (s !== ws) send(s, { t: 'friend-added', friend: publicProfile(inv.from) });
      sendTo(inv.from, { t: 'friend-added', friend: publicProfile(me) });
      break;
    }
    case 'friend-remove': {
      const key = pairKey(me, String(m.username));
      db.friendships = db.friendships.filter((p) => p !== key);
      save();
      sendTo(me, { t: 'friend-removed', username: m.username });
      sendTo(m.username, { t: 'friend-removed', username: me });
      break;
    }
    case 'signal': {
      // Segnali WebRTC: gia' cifrati e autenticati dai client, li inoltriamo e basta.
      if (!areFriends(me, m.to) || !str(m.data, 64 * 1024)) return;
      sendTo(m.to, { t: 'signal', from: me, data: m.data });
      break;
    }
    case 'relay': {
      // Messaggio cifrato end-to-end: consegnato subito se l'amico e' online,
      // altrimenti tenuto in coda fino alla consegna (poi cancellato).
      if (!areFriends(me, m.to) || !str(m.id, 64) || !str(m.data, MAX_WS_PAYLOAD)) return;
      const item = { id: m.id, from: me, data: m.data, ts: Date.now() };
      const q = (db.queue[m.to] = db.queue[m.to] || []);
      if (q.length >= MAX_QUEUE_PER_USER) return send(ws, { t: 'relay-rejected', id: m.id, reason: 'coda piena' });
      q.push(item);
      save();
      sendTo(m.to, { t: 'relay-batch', items: [item] });
      send(ws, { t: 'relay-stored', id: m.id });
      if (m.notify) pushIfAway(m.to, me, m.notify);
      break;
    }
    case 'relay-ack': {
      if (!Array.isArray(m.ids) || !db.queue[me]) return;
      const ids = new Set(m.ids);
      db.queue[me] = db.queue[me].filter((x) => !ids.has(x.id));
      if (!db.queue[me].length) delete db.queue[me];
      save();
      break;
    }
    case 'ping':
      send(ws, { t: 'pong' });
      break;
    case 'visibility': {
      const wasBg = publicProfile(me).bg;
      ws.hidden = !!m.hidden;
      ws.bg = !!m.bg && ws.hidden;
      if (publicProfile(me).bg !== wasBg) broadcastPresence(me);
      break;
    }
    case 'notify': {
      // il messaggio e' andato in P2P: se l'amico non sta guardando l'app, una notifica
      if (!areFriends(me, m.to)) return;
      pushIfAway(m.to, me, m.kind);
      break;
    }
    case 'ring': {
      // chiamata verso un amico con l'app in background: la notifica lo fa "squillare"
      if (!areFriends(me, m.to)) return;
      const pushed = pushIfAway(m.to, me, m.video ? 'video' : 'call');
      send(ws, { t: 'ring-result', reqId: m.reqId, pushed });
      break;
    }
    case 'push-subscribe': {
      if (!validSub(m.sub)) return;
      const sub = { endpoint: m.sub.endpoint, keys: { p256dh: m.sub.keys.p256dh, auth: m.sub.keys.auth } };
      // un endpoint appartiene a un solo utente (cambio account sullo stesso telefono)
      for (const [u, list] of Object.entries(db.push)) {
        db.push[u] = list.filter((x) => x.endpoint !== sub.endpoint);
        if (!db.push[u].length) delete db.push[u];
      }
      const list = (db.push[me] = db.push[me] || []);
      list.push(sub);
      if (list.length > MAX_SUBS_PER_USER) list.splice(0, list.length - MAX_SUBS_PER_USER);
      save();
      break;
    }
    case 'push-unsubscribe': {
      if (!db.push[me] || !str(m.endpoint, 1024)) return;
      db.push[me] = db.push[me].filter((x) => x.endpoint !== m.endpoint);
      if (!db.push[me].length) delete db.push[me];
      save();
      break;
    }
  }
}

// ---------------------------------------------------------------- riunioni
// Il server fa solo da "centralino": tiene una stanza per ogni riunione aperta,
// con la sala d'attesa, e inoltra i segnali WebRTC tra l'host e gli ospiti.
// Tutto il resto (audio, video, chat) passa tra i browser, ospitato dall'host.
// I segnali sono cifrati con un segreto che sta solo nel link (dopo il #).
const rooms = new Map(); // roomId -> { host, hostUser, guests: Map(pid -> { ws, admitted }) }
const ROOM_RE = /^[A-Za-z0-9_-]{16,32}$/;
const MAX_KNOCKS = 32;

function meetSocket(ws, username) {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.meet = null; // { room, role: 'host'|'guest', pid }
  send(ws, { t: 'meet-hello', user: username });
  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    try {
      meetHandle(ws, username, m);
    } catch (e) {
      console.error('Errore riunione', e);
    }
  });
  ws.on('close', () => meetLeave(ws));
}

function meetLeave(ws) {
  const mt = ws.meet;
  if (!mt) return;
  ws.meet = null;
  const room = rooms.get(mt.room);
  if (!room) return;
  if (mt.role === 'host') {
    if (room.host !== ws) return;
    for (const g of room.guests.values()) {
      send(g.ws, { t: 'meet-ended', reason: 'host' });
      g.ws.meet = null;
    }
    rooms.delete(mt.room);
  } else if (room.guests.get(mt.pid)?.ws === ws) {
    room.guests.delete(mt.pid);
    send(room.host, { t: 'meet-left', pid: mt.pid });
  }
}

function meetHandle(ws, username, m) {
  const mt = ws.meet;
  const room = mt && rooms.get(mt.room);
  switch (m.t) {
    case 'meet-open': {
      if (!username) return send(ws, { t: 'meet-error', error: 'Per ospitare una riunione devi accedere' });
      if (!ROOM_RE.test(m.room) || mt) return;
      const old = rooms.get(m.room);
      if (old && old.hostUser !== username) return send(ws, { t: 'meet-error', error: 'Riunione già ospitata da un altro utente' });
      if (old) {
        // l'host ha riaperto la pagina: la vecchia sessione termina
        send(old.host, { t: 'meet-ended', reason: 'replaced' });
        old.host.meet = null;
        for (const g of old.guests.values()) send(g.ws, { t: 'meet-ended', reason: 'host' }), (g.ws.meet = null);
      }
      rooms.set(m.room, { host: ws, hostUser: username, guests: new Map() });
      ws.meet = { room: m.room, role: 'host' };
      send(ws, { t: 'meet-opened' });
      break;
    }
    case 'meet-knock': {
      if (mt || !ROOM_RE.test(m.room) || !str(m.data, 4096)) return;
      const r = rooms.get(m.room);
      if (!r) return send(ws, { t: 'meet-error', error: 'La riunione non è attiva: l\'host deve avere la pagina aperta' });
      if (r.guests.size >= MAX_KNOCKS) return send(ws, { t: 'meet-error', error: 'Riunione piena' });
      const pid = randomToken(9);
      r.guests.set(pid, { ws, admitted: false });
      ws.meet = { room: m.room, role: 'guest', pid };
      send(ws, { t: 'meet-waiting', pid });
      send(r.host, { t: 'meet-knock', pid, user: username, data: m.data });
      break;
    }
    case 'meet-admit':
    case 'meet-deny':
    case 'meet-kick': {
      if (!room || mt.role !== 'host') return;
      const g = room.guests.get(m.pid);
      if (!g) return;
      if (m.t === 'meet-admit') {
        g.admitted = true;
        send(g.ws, { t: 'meet-admitted' });
      } else {
        send(g.ws, { t: 'meet-ended', reason: m.t === 'meet-deny' ? 'denied' : 'kicked' });
        g.ws.meet = null;
        room.guests.delete(m.pid);
      }
      break;
    }
    case 'meet-signal': {
      if (!room || !str(m.data, 64 * 1024)) return;
      if (mt.role === 'host') {
        const g = room.guests.get(m.pid);
        if (g && g.admitted) send(g.ws, { t: 'meet-signal', data: m.data });
      } else {
        const g = room.guests.get(mt.pid);
        if (g && g.admitted) send(room.host, { t: 'meet-signal', pid: mt.pid, data: m.data });
      }
      break;
    }
    case 'meet-leave':
      meetLeave(ws);
      break;
  }
}

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000).unref();

server.listen(PORT, () => console.log(`Trillo Messenger su http://localhost:${PORT}`));
