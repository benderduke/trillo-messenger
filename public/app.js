// Trillo Messenger - applicazione client.
import * as C from './crypto.js';
import { LocalStore, normalize } from './db.js';
import { PeerLink } from './peer.js';
import { sounds } from './sounds.js';
import { keepAwake } from './wakelock.js';

// Cartella in cui gira l'app (es. "/" in locale, "/trillo/" dietro nginx).
const BASE = new URL('./', location.href).pathname;
const $ = (sel, el = document) => el.querySelector(sel);
const h = (tag, props = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
};

const STATUS_LABEL = { online: 'Online', busy: 'Occupato', away: 'Torno subito', invisible: 'Invisibile', offline: 'Offline' };
const MAX_FILE = 500 * 1024 * 1024;
const MAX_VOICE_SEC = 120;
const NUDGE_COOLDOWN = 5000;
const MAX_GROUP_FILE = 2 * 1024 * 1024; // i file nei gruppi passano cifrati dal server
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const EMOJI = '🙂 😄 😂 😉 😊 😍 😘 😎 🤔 😮 😢 😭 😠 😛 😴 🥳 👍 👎 👋 🙏 ❤️ 💔 🔥 ⭐ 🎉 🎂 ☕ 🍕 🍺 🎵 📞 💡 🌞 🌧️ 🐱 🐶'.split(' ');
const EMOTICONS = { ':)': '🙂', ':-)': '🙂', ':(': '🙁', ':-(': '🙁', ';)': '😉', ';-)': '😉', ':D': '😄', ':-D': '😄', ':P': '😛', ':p': '😛', ':O': '😮', ':o': '😮', ":'(": '😢', '8)': '😎', ':@': '😠', '<3': '❤️', '</3': '💔', '(y)': '👍', '(n)': '👎' };

const S = {
  store: null,
  session: null, // { token, username, privateKey, pqSeed }
  me: null,
  friends: new Map(),
  groups: new Map(), // gid -> conversazione di gruppo (vedi "gruppi")
  chats: new Map(),
  ws: null,
  wsBackoff: 1000,
  serverQueue: Promise.resolve(),
  reqs: new Map(),
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  call: null,
  z: 10,
  progress: new Map(),
  stopped: false,
  invite: null,
  initialSync: false,
  online: false, // collegati al server in questo momento
  outbox: [], // id dei messaggi in uscita non ancora confermati (vedi "coda in uscita")
  canSend: false, // server collegato e coda in uscita smaltita
  config: false, // api/config letta (server ICE)
  pushOn: false, // notifiche push attive su questo dispositivo
  bg: false, // app in background sul telefono: niente P2P, si passa dal server
  reconnTimer: null,
  pingTimer: null,
  held: null, // messaggi nuovi da annunciare a fine consegna (vedi holdNews)
  pendingHash: null, // "#chat=utente" o "#meet" da gestire dopo il primo collegamento
};
const me = () => S.session.username;
// Identifica questa istanza dell'app: lo stesso utente puo' essere online su piu' dispositivi.
const DEVICE = crypto.randomUUID();
const MAX_DEVICES = 8; // collegamenti contemporanei con uno stesso amico

// ======================================================================= avvio
boot();

async function boot() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register(BASE + 'sw.js', { scope: BASE }).catch(() => {});
    // clic su una notifica mentre l'app e' gia' aperta
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.t === 'open-chat') {
        S.pendingHash = { chat: String(e.data.user || '') };
        handlePendingHash();
      }
    });
  }
  setupInstall();
  setupLifecycle();
  parseInvite();
  // link d'invito aperto mentre l'app e' gia' caricata
  addEventListener('hashchange', () => {
    parseInvite();
    if (S.invite && S.initialSync && !S.stopped) processInvite();
    else if (S.invite && !S.session) $('#invite-banner').hidden = false;
  });
  setupTabGuard();
  loadConfig();
  setupAuthUI();
  setupMainUI();
  const last = localStorage.getItem('trillo.lastUser');
  if (last) {
    try {
      const store = await LocalStore.open(last);
      const session = await store.get('session');
      if (session && session.privateKey) {
        S.store = store;
        S.session = session;
        return startApp();
      }
    } catch (e) {
      console.warn(e);
    }
  }
  showAuth();
}

async function loadConfig() {
  try {
    const c = await getJson(BASE + 'api/config', {}, 5000);
    if (c.iceServers) S.iceServers = c.iceServers;
    S.config = true;
  } catch {}
}

function parseInvite() {
  // "#chat=utente" o "#chat=g:gruppo" (dalle notifiche)
  const c = location.hash.replace(/%3A/i, ':').match(/^#chat=(g:[A-Za-z0-9_-]{16,32}|[a-z0-9._-]{3,32})$/);
  if (c || location.hash === '#meet') {
    S.pendingHash = c ? { chat: c[1] } : { meet: true };
    history.replaceState(null, '', location.pathname);
    handlePendingHash();
  }
  const m = location.hash.match(/invite=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)/);
  if (m) {
    sessionStorage.setItem('trillo.invite', JSON.stringify({ token: m[1], fp: m[2] }));
    history.replaceState(null, '', location.pathname);
  }
  const saved = sessionStorage.getItem('trillo.invite');
  S.invite = saved ? JSON.parse(saved) : null;
}

// Una sola scheda attiva per volta: evita doppie connessioni P2P.
function setupTabGuard() {
  if (!('BroadcastChannel' in window)) return;
  const bc = new BroadcastChannel('trillo-tabs');
  bc.postMessage('claim');
  bc.onmessage = (e) => {
    if (e.data !== 'claim' || !S.session || S.stopped) return;
    S.stopped = true;
    try {
      S.ws && S.ws.close();
    } catch {}
    for (const f of S.friends.values()) closeLinks(f);
    modal('Trillo è aperto altrove', (body, close) => {
      body.append(h('p', { text: 'Hai aperto Trillo in un\'altra scheda o finestra. Qui è stato messo in pausa.' }));
      body.append(h('div', { class: 'actions' }, h('button', { class: 'btn primary', text: 'Usa qui', onclick: () => location.reload() })));
    }, { closable: false });
  };
}

// ======================================================================= accesso
let authMode = 'login';
function setupAuthUI() {
  document.querySelectorAll('#auth .tab').forEach((t) =>
    t.addEventListener('click', () => {
      authMode = t.dataset.mode;
      document.querySelectorAll('#auth .tab').forEach((x) => x.classList.toggle('active', x === t));
      document.querySelectorAll('#auth .reg-only').forEach((x) => (x.hidden = authMode !== 'register'));
      $('#auth-submit').textContent = authMode === 'login' ? 'Accedi' : 'Crea account';
      $('#auth-form [name=password]').autocomplete = authMode === 'login' ? 'current-password' : 'new-password';
      $('#auth-error').textContent = '';
    })
  );
  $('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const btn = $('#auth-submit');
    const err = $('#auth-error');
    err.textContent = '';
    const username = form.username.value.trim().toLowerCase();
    const password = form.password.value;
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = 'Un attimo...';
    try {
      if (authMode === 'register') {
        if (password !== form.password2.value) throw new Error('Le password non coincidono');
        await register(username, form.displayName.value.trim() || username, password);
      } else await login(username, password);
      form.reset();
      startApp();
    } catch (ex) {
      err.textContent = ex.message || 'Errore';
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  });
}

// Richiesta al server con un tempo massimo: se il Raspberry e' spento la connessione
// puo' restare appesa per minuti. 502-504 = nginx risponde ma Trillo e' fermo.
async function getJson(path, opts = {}, ms = 15000) {
  let r;
  try {
    r = await fetch(path, { ...opts, signal: AbortSignal.timeout(ms) });
  } catch {}
  if (!r || (r.status >= 502 && r.status <= 504)) throw new Error('Il server non risponde: per accedere o registrarsi serve il collegamento. Riprova tra poco.');
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Errore del server');
  return data;
}
const api = (path, body, ms) => getJson(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, ms);

async function register(username, displayName, password) {
  const identity = await C.generateIdentity();
  const pqSeed = C.newPqSeed();
  const authSalt = C.b64.enc(C.randomBytes(16));
  const [authKey, encPrivateKey, publicKey] = await Promise.all([
    C.deriveAuthKey(password, authSalt),
    C.wrapPrivateKey(identity.privateKey, password, pqSeed),
    C.exportPublic(identity.publicKey),
  ]);
  const pqPublicKey = C.pqKeys(pqSeed).publicKey;
  const res = await api(BASE + 'api/register', { username, displayName, authKey, authSalt, publicKey, pqPublicKey, encPrivateKey });
  const { privateKey } = await C.unwrapPrivateKey(encPrivateKey, password);
  await saveSession(res, privateKey, pqSeed);
}

async function login(username, password) {
  const pre = await getJson(BASE + 'api/prelogin?username=' + encodeURIComponent(username));
  const authKey = await C.deriveAuthKey(password, pre.authSalt);
  const res = await api(BASE + 'api/login', { username, authKey });
  let unwrapped;
  try {
    unwrapped = await C.unwrapPrivateKey(res.user.encPrivateKey, password);
  } catch {
    throw new Error('Impossibile sbloccare la chiave di cifratura');
  }
  let { privateKey, pqSeed, jwk } = unwrapped;
  if (!pqSeed) pqSeed = await upgradeToPq(res.token, jwk, password);
  jwk = null;
  await saveSession(res, privateKey, pqSeed);
}

// Account creato prima della crittografia post-quantistica: generiamo la coppia
// ML-KEM-768, ricifriamo il contenitore della chiave privata con la password
// (che qui abbiamo) e lo pubblichiamo insieme alla nuova chiave pubblica.
// Se non riesce (es. server vecchio) si continua con la sola crittografia classica.
async function upgradeToPq(token, jwk, password) {
  try {
    const pqSeed = C.newPqSeed();
    const encPrivateKey = await C.wrapPrivateKey(jwk, password, pqSeed);
    await api(BASE + 'api/pq-upgrade', { token, pqPublicKey: C.pqKeys(pqSeed).publicKey, encPrivateKey });
    return pqSeed;
  } catch (e) {
    console.warn('aggiornamento post-quantistico non riuscito:', e.message);
    return null;
  }
}

async function saveSession(res, privateKey, pqSeed) {
  const username = res.user.username;
  S.store = await LocalStore.open(username);
  S.session = { token: res.token, username, privateKey, pqSeed: pqSeed || null };
  await S.store.set('session', S.session);
  localStorage.setItem('trillo.lastUser', username);
}

function showAuth(message) {
  $('#main').hidden = true;
  $('#auth').hidden = false;
  $('#invite-banner').hidden = !S.invite;
  if (message) $('#auth-error').textContent = message;
}

async function logout(wipe) {
  if (!S.online) {
    const ok = await confirmBox('Il server non risponde: se esci adesso non potrai rientrare, né leggere le chat, finché non torna raggiungibile. Uscire lo stesso?');
    if (!ok) return;
  }
  await Promise.race([stopPush(), new Promise((r) => setTimeout(r, 5000))]);
  S.stopped = true;
  clearTimeout(snapTimer);
  try {
    await api(BASE + 'api/logout', { token: S.session.token }, 5000);
  } catch {}
  try {
    S.ws && S.ws.close();
  } catch {}
  if (S.call) endCall(true, 'ended');
  for (const f of S.friends.values()) closeLinks(f);
  const u = S.session.username;
  if (wipe) {
    S.store.db.close();
    await LocalStore.destroy(u);
  } else {
    await S.store.del('session');
    await S.store.del('snapshot');
  }
  localStorage.removeItem('trillo.lastUser');
  location.reload();
}

// ======================================================================= server
function startApp() {
  S.stopped = false;
  $('#auth').hidden = true;
  $('#main').hidden = false;
  // prima quello che c'e' sul dispositivo, poi (in coda) quello che dice il server
  S.serverQueue = S.serverQueue.then(loadSnapshot).catch((e) => console.warn('copia locale', e));
  connect();
}

// ---------------------------------------------------------------- avvio senza server
// L'ultimo stato ricevuto dal server (profilo, amici, gruppi) resta anche in IndexedDB:
// all'avvio lo si carica subito, cosi' lista, chiavi e cronologia ci sono anche se il
// server non risponde. Appena arriva lo "state" vero, vale quello.
let snapTimer = null;
const SNAPSHOT_ON = new Set(['self', 'presence', 'friend-added', 'friend-removed', 'pq-ct', 'group', 'group-removed']);

async function loadSnapshot() {
  S.outbox = (await S.store.get('outbox')) || [];
  await parkOutbox();
  const snap = await S.store.get('snapshot');
  if (snap && !S.initialSync) {
    setMe(snap.me);
    for (const p of snap.friends) await upsertFriend({ ...p, online: false, bg: false, status: 'offline' }, { quiet: true });
    // rekey: solo su richiesta attuale del server
    for (const v of snap.groups) await onGroupState({ ...v, rekey: false });
  }
  renderContacts();
  handlePendingHash();
}

async function saveSnapshot() {
  clearTimeout(snapTimer);
  snapTimer = null;
  if (!S.initialSync || S.stopped) return;
  await S.store
    .set('snapshot', { me: S.me, friends: [...S.friends.values()].map((f) => f.profile), groups: [...S.groups.values()].map((g) => g.view) })
    .catch((e) => console.warn('copia locale', e));
}
function snapshotSoon() {
  if (!snapTimer) snapTimer = setTimeout(saveSnapshot, 1000);
}

// Sessione non piu' valida: via dalla memoria amici, chiavi e finestre, che potrebbero
// restare a un altro utente che accede da qui.
function resetMemory() {
  clearTimeout(snapTimer);
  snapTimer = null;
  for (const f of S.friends.values()) closeLinks(f);
  for (const chat of [...S.chats.values()]) closeChat(chat);
  S.friends.clear();
  S.groups.clear();
  S.me = null;
  S.selfKey = null;
  S.initialSync = false;
  S.canSend = false;
  S.outbox = []; // resta in IndexedDB: riparte al prossimo accesso
}

const CONNECT_TIMEOUT = 10000;
function connect() {
  if (S.stopped) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = (S.ws = new WebSocket(`${proto}://${location.host}${BASE}ws?token=${encodeURIComponent(S.session.token)}`));
  // server spento: il tentativo puo' restare appeso per minuti, meglio ricominciare
  const giveUp = setTimeout(() => ws.close(), CONNECT_TIMEOUT);
  if (!S.online) offlineSoon();
  ws.onopen = () => {
    clearTimeout(giveUp);
    S.wsBackoff = 1000;
    setConn(true);
    if (!S.config) S.serverQueue = S.serverQueue.then(loadConfig);
    reportVisibility();
  };
  ws.onmessage = (e) => {
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    S.serverQueue = S.serverQueue.then(() => onServer(m)).catch((err) => console.error('server msg', m.t, err));
  };
  ws.onclose = () => {
    clearTimeout(giveUp);
    if (S.ws !== ws) return; // gia' sostituito da un collegamento nuovo
    setConn(false);
    if (S.stopped) return;
    clearTimeout(S.reconnTimer);
    S.reconnTimer = setTimeout(connect, S.wsBackoff);
    S.wsBackoff = Math.min(S.wsBackoff * 2, 30000);
  };
}

function wsSend(obj) {
  if (S.ws && S.ws.readyState === 1) {
    S.ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

let reqCounter = 0;
function request(obj, replyType) {
  return new Promise((resolve, reject) => {
    const reqId = ++reqCounter;
    S.reqs.set(reqId, resolve);
    if (!wsSend({ ...obj, reqId })) {
      S.reqs.delete(reqId);
      reject(new Error('Non sei connesso al server'));
    }
    setTimeout(() => S.reqs.has(reqId) && (S.reqs.delete(reqId), reject(new Error('Il server non risponde'))), 15000);
  });
}

function setConn(ok) {
  const d = $('#conn-dot');
  d.className = 'conn-dot ' + (ok ? 'ok' : 'bad');
  d.title = ok ? 'Connesso al server' : 'Disconnesso, riprovo...';
  if (!ok && S.online) S.serverQueue = S.serverQueue.then(parkOutbox).catch((e) => console.warn('coda in uscita', e));
  S.online = ok;
  if (!ok) S.canSend = false;
  if (ok) {
    clearTimeout(offlineTimer);
    offlineTimer = null;
    $('#offline-banner').hidden = true;
  } else offlineSoon();
  for (const c of S.chats.values()) updateChatHeader(c.f);
}

// L'avviso compare solo se il server manca da qualche secondo, non a ogni breve interruzione.
let offlineTimer = null;
function offlineSoon() {
  if (!offlineTimer) offlineTimer = setTimeout(() => ($('#offline-banner').hidden = S.stopped), 3000);
}

async function onServer(m) {
  if (m.reqId && S.reqs.has(m.reqId)) {
    S.reqs.get(m.reqId)(m);
    S.reqs.delete(m.reqId);
    return;
  }
  if (SNAPSHOT_ON.has(m.t)) snapshotSoon();
  switch (m.t) {
    case 'auth-failed':
      S.stopped = true;
      resetMemory();
      await S.store.del('session');
      await S.store.del('snapshot');
      localStorage.removeItem('trillo.lastUser');
      showAuth('Sessione scaduta, accedi di nuovo.');
      break;
    case 'state': {
      setMe(m.me);
      const wanted = localStorage.getItem('trillo.status.' + me());
      if (wanted && wanted !== m.me.status) wsSend({ t: 'presence', status: wanted });
      const names = new Set(m.friends.map((f) => f.username));
      for (const [u, f] of S.friends) if (!names.has(u)) removeFriendLocal(f);
      for (const p of m.friends) await upsertFriend(p, { quiet: true, greet: true });
      const gids = new Set((m.groups || []).map((g) => g.gid));
      for (const gid of [...S.groups.keys()]) if (!gids.has(gid)) await onGroupRemoved(gid, false);
      for (const v of m.groups || []) await onGroupState(v);
      S.initialSync = true;
      saveSnapshot();
      renderContacts();
      flushDeletes().catch((e) => console.warn('cancellazioni', e));
      if (S.invite) processInvite();
      setupPush();
      handlePendingHash();
      await flushOutbox();
      break;
    }
    case 'pong':
      clearTimeout(S.pingTimer);
      break;
    case 'self':
      setMe(m.me);
      break;
    case 'presence':
      await upsertFriend(m.friend);
      break;
    case 'friend-added': {
      await upsertFriend(m.friend, { quiet: true });
      renderContacts();
      const f = S.friends.get(m.friend.username);
      await systemMessage(f, `Tu e ${f.profile.displayName} ora siete amici.`);
      toast('Nuovo amico', `${f.profile.displayName} ha accettato il tuo invito`, () => openChat(f));
      sounds.play('online');
      break;
    }
    case 'friend-removed': {
      const f = S.friends.get(m.username);
      if (f) removeFriendLocal(f);
      renderContacts();
      break;
    }
    case 'signal':
      await onSignal(m.from, m.data);
      break;
    case 'pq-ct': {
      const f = S.friends.get(m.from);
      if (f) {
        f.profile.pqCt = m.data;
        await updatePq(f).catch((e) => console.warn('scambio post-quantistico', m.from, e));
      }
      break;
    }
    case 'relay-batch': {
      const ids = [];
      await holdNews(async () => {
        for (const it of m.items) {
          ids.push(it.id);
          if (it.gid) await onGroupIncoming(it).catch((e) => console.warn(e));
          else await onIncoming(it.from, it.data, 'relay').catch((e) => console.warn(e));
        }
      });
      wsSend({ t: 'relay-ack', ids });
      break;
    }
    case 'relay-stored': {
      if (await S.store.get('del:' + m.id)) return S.store.del('del:' + m.id);
      leaveOutbox(m.id);
      const msg = await S.store.getMessage(m.id);
      if (msg && UNSENT.includes(msg.status)) setStatus(msg, 'queued');
      break;
    }
    case 'group':
      await onGroupState(m.group);
      flushDeletes().catch((e) => console.warn('cancellazioni', e)); // forse aspettavano la chiave
      break;
    case 'group-removed':
      await onGroupRemoved(m.gid, m.closed);
      break;
    case 'group-stored': {
      if (await S.store.get('del:' + m.id)) {
        // qualcuno ha la coda piena: si riprova al prossimo collegamento
        if (!m.full) await S.store.del('del:' + m.id);
        break;
      }
      leaveOutbox(m.id);
      const msg = await S.store.getMessage(m.id);
      if (msg && UNSENT.includes(msg.status)) setStatus(msg, 'sent');
      if (m.full) toast('Gruppo', `${m.full} membri hanno la coda piena: non riceveranno questo messaggio`);
      break;
    }
    case 'relay-rejected': {
      leaveOutbox(m.id);
      const msg = await S.store.getMessage(m.id);
      if (msg && UNSENT.includes(msg.status)) setStatus(msg, 'failed');
      break;
    }
  }
}

// ======================================================================= profilo
function setMe(p) {
  S.me = p;
  localStorage.setItem('trillo.displayName.' + p.username, p.displayName);
  $('#me-name').value = p.displayName;
  $('#me-psm').value = p.psm || '';
  $('#me-status').value = p.status || 'online';
  const av = $('#me-avatar');
  paintAvatar(av, p.username, p.displayName);
  av.dataset.status = p.status || 'online';
}

function paintAvatar(el, username, name) {
  let hash = 0;
  for (const ch of username) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = hash % 360;
  el.style.background = `linear-gradient(135deg, hsl(${hue} 70% 62%), hsl(${(hue + 40) % 360} 65% 45%))`;
  el.textContent = (name || username).trim().charAt(0).toUpperCase();
}

function setupMainUI() {
  const commit = (field) => () => {
    const v = $(field === 'psm' ? '#me-psm' : '#me-name').value.trim();
    if (field === 'displayName' && !v) return setMe(S.me);
    if (S.me && S.me[field] !== v) {
      if (!wsSend({ t: 'presence', [field]: v })) {
        toast('Senza server', 'Nome e messaggio personale si possono cambiare solo quando il server risponde.');
        return setMe(S.me);
      }
      S.me[field] = v;
      snapshotSoon();
    }
  };
  for (const [id, field] of [['#me-name', 'displayName'], ['#me-psm', 'psm']]) {
    $(id).addEventListener('change', commit(field));
    $(id).addEventListener('keydown', (e) => e.key === 'Enter' && e.target.blur());
  }
  $('#me-status').addEventListener('change', (e) => {
    localStorage.setItem('trillo.status.' + me(), e.target.value);
    $('#me-avatar').dataset.status = e.target.value;
    wsSend({ t: 'presence', status: e.target.value });
  });
  $('#btn-add').addEventListener('click', createInvite);
  $('#btn-meet').addEventListener('click', () => createMeeting());
  $('#btn-group').addEventListener('click', () => editGroup(null));
  $('#btn-find').addEventListener('click', () => openSearch());
  $('#search').addEventListener('input', renderContacts);
  // Invio nella casella degli amici: cerca la stessa cosa dentro i messaggi
  $('#search').addEventListener('keydown', (e) => e.key === 'Enter' && e.target.value.trim() && openSearch({ q: e.target.value.trim() }));
  addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || (e.shiftKey && e.key.toLowerCase() === 'f')) && S.session && !$('#main').hidden) {
      e.preventDefault();
      openSearch();
    }
  });
  const soundBtn = $('#btn-sound');
  const paintSound = () => (soundBtn.textContent = sounds.muted ? '🔇' : '🔊');
  paintSound();
  soundBtn.addEventListener('click', () => {
    sounds.muted = !sounds.muted;
    localStorage.setItem('trillo.muted', sounds.muted ? '1' : '0');
    paintSound();
  });
  const notifyBtn = $('#btn-notify');
  if (!('Notification' in window)) notifyBtn.hidden = true;
  else if (Notification.permission === 'granted') notifyBtn.hidden = true;
  notifyBtn.title = 'Attiva le notifiche (messaggi, trilli e chiamate anche con l\'app chiusa)';
  notifyBtn.addEventListener('click', async () => {
    const p = await Notification.requestPermission();
    if (p === 'granted') {
      notifyBtn.hidden = true;
      setupPush();
    }
  });
  $('#btn-menu').addEventListener('click', showMenu);
  $('#main').addEventListener('pointerdown', () => focusWindow($('#main')));
}

function showMenu() {
  modal('Il mio account', async (body, close) => {
    // S.me manca solo se il server non ha mai risposto e non c'e' ancora una copia locale
    const fp = S.me && (await C.fingerprint(S.me.publicKey));
    body.append(
      h('p', {}, S.online ? 'Sei connesso come ' : 'Senza server. Il tuo account è ', h('b', { text: S.me ? S.me.displayName : me() }), ` (@${me()}).`),
      fp ? h('p', { class: 'hint', text: 'Impronta della tua chiave pubblica: ' + fp }) : '',
      h('p', {
        class: 'hint',
        text: S.session.pqSeed
          ? '🛡️ Crittografia post-quantistica attiva (P-256 + ML-KEM-768).'
          : '⚠️ Crittografia post-quantistica non ancora attiva su questo account: esci e rientra con la password per attivarla.',
      }),
      appInfoBox(),
      h(
        'div',
        { class: 'menu-list' },
        h('button', { class: 'btn', text: 'Esci', onclick: () => logout(false) }),
        h('button', {
          class: 'btn danger',
          text: 'Esci e cancella le chat da questo dispositivo',
          onclick: () => confirmBox('Cancellare tutte le chat salvate su questo dispositivo? Non si possono recuperare.').then((ok) => ok && logout(true)),
        })
      )
    );
  });
}

// ======================================================================= amici
async function upsertFriend(p, { quiet = false, greet = false } = {}) {
  let f = S.friends.get(p.username);
  const wasOnline = f ? f.profile.online : false;
  const wasBg = f ? f.profile.bg : false;
  if (!f) {
    f = { profile: p, unread: 0, links: new Map(), devices: new Set(), retries: new Map(), signals: Promise.resolve(), frags: new Map(), outgoing: new Map(), incoming: new Map(), lastNudge: 0, key2: null, pq: {} };
    S.friends.set(p.username, f);
    f.key = await C.deriveFriendKey(S.session.privateKey, me(), p.publicKey, p.username);
    await checkPin(f);
  } else {
    if (p.publicKey.x !== f.profile.publicKey.x || p.publicKey.y !== f.profile.publicKey.y) {
      f.key = await C.deriveFriendKey(S.session.privateKey, me(), p.publicKey, p.username);
      f.key2 = null;
      f.pq = {};
      f.profile = p;
      await checkPin(f);
    }
    f.profile = p;
  }
  await updatePq(f).catch((e) => console.warn('scambio post-quantistico', p.username, e));
  if (p.online && !p.bg && (greet || !wasOnline || wasBg)) sayHello(f);
  // amico offline o con l'app in background sul telefono: si passa dal server (con notifica push)
  if ((!p.online || p.bg) && !(S.call && S.call.f === f)) closeLinks(f);
  if (!quiet && p.online && !wasOnline && S.initialSync) {
    sounds.play('online');
    toast(p.displayName, 'è appena entrato in linea', () => openChat(f));
  }
  if (!quiet) renderContacts();
  updateChatHeader(f);
}

// ============================================================ post-quantistico
// Scambio ML-KEM-768 per un'amicizia (vedi crypto.js). Ognuno dei due incapsula
// un segreto verso la chiave ML-KEM dell'altro e lo deposita sul server, sigillato
// con la chiave classica dell'amicizia: cosi' il server non puo' sostituire le
// chiavi ML-KEM senza essere scoperto. Quando ci sono entrambi i segreti, la
// chiave dell'amicizia diventa ibrida (v2) e da li' in poi si usa solo quella.
async function updatePq(f) {
  const p = f.profile;
  const seed = S.session.pqSeed;
  if (!seed || !p.pqPublicKey || !S.me || !S.me.pqPublicKey) return;
  const st = f.pq;
  if (st.pub !== p.pqPublicKey) {
    const out = await C.pqEncapsulate(seed, me(), p.pqPublicKey, p.username);
    Object.assign(st, { pub: p.pqPublicKey, out, sent: false, ctIn: null });
  }
  // 1) il nostro segreto verso l'amico (deterministico: uguale su tutti i nostri dispositivi)
  if (!p.pqCtOut && !st.sent) {
    const rec = { ct: st.out.cipherText, to: await C.pqKeyId(p.pqPublicKey), from: await C.pqKeyId(S.me.pqPublicKey) };
    if (wsSend({ t: 'pq-ct', to: p.username, data: await C.seal(f.key, rec, `pq:${me()}>${p.username}`) })) st.sent = true;
  }
  // 2) il segreto dell'amico verso di noi
  if (p.pqCt && p.pqCt !== st.ctIn) {
    let rec;
    try {
      rec = await C.open(f.key, p.pqCt, `pq:${p.username}>${me()}`);
    } catch {
      return console.warn('scambio post-quantistico non autentico scartato');
    }
    if (rec.to !== (await C.pqKeyId(S.me.pqPublicKey)) || rec.from !== (await C.pqKeyId(p.pqPublicKey)))
      return console.warn('scambio post-quantistico con chiavi inattese scartato');
    const ssIn = C.pqDecapsulate(seed, rec.ct);
    f.key2 = await C.deriveHybridFriendKey(S.session.privateKey, me(), p.publicKey, p.username, st.out.sharedSecret, ssIn);
    ssIn.fill(0);
    st.ctIn = p.pqCt;
    if (st.waiters) st.waiters.splice(0).forEach((w) => w());
    updateChatHeader(f);
  }
}

// Un messaggio v2 puo' arrivare (via P2P) un attimo prima del segreto dell'amico
// (via server): aspettiamo un po' prima di arrenderci.
function waitKey2(f, ms = 15000) {
  if (f.key2) return Promise.resolve(true);
  return new Promise((resolve) => {
    const w = () => resolve(true);
    (f.pq.waiters = f.pq.waiters || []).push(w);
    setTimeout(() => resolve(!!f.key2), ms);
  });
}

async function sealFor(f, obj, aad) {
  return f.key2 ? C.seal(f.key2, obj, aad, 2) : C.seal(f.key, obj, aad);
}

async function openFrom(f, sealed, aad) {
  if (C.sealedVersion(sealed) === 2) {
    if (!f.key2 && !(await waitKey2(f))) throw new Error('chiave post-quantistica non disponibile');
    const obj = await C.open(f.key2, sealed, aad);
    if (!f.pqStrict) await markPqStrict(f);
    return obj;
  }
  // Una volta ricevuto un messaggio ibrido, non accettiamo piu' messaggi solo classici
  // da quell'amico (niente "downgrade").
  if (f.pqStrict === undefined) f.pqStrict = !!(((await S.store.get('pins')) || {})[f.profile.username] || {}).pq;
  if (f.pqStrict) throw new Error('messaggio solo classico rifiutato: la conversazione è post-quantistica');
  return C.open(f.key, sealed, aad);
}

async function markPqStrict(f) {
  f.pqStrict = true;
  const pins = (await S.store.get('pins')) || {};
  const pin = pins[f.profile.username];
  if (pin && !pin.pq) {
    pin.pq = true;
    await S.store.set('pins', pins);
  }
}

// "Trust on first use": ricordiamo l'impronta della chiave e avvisiamo se cambia.
async function checkPin(f, verified = false) {
  const pins = (await S.store.get('pins')) || {};
  const fp = await C.fingerprint(f.profile.publicKey);
  const old = pins[f.profile.username];
  if (old && old.fp !== fp) {
    await systemMessage(f, `⚠️ La chiave di sicurezza di ${f.profile.displayName} è cambiata. Verificate il numero di sicurezza (🛡️) prima di condividere cose riservate.`);
    toast('Attenzione', `La chiave di ${f.profile.displayName} è cambiata`, () => openChat(f));
  }
  if (!old || old.fp !== fp || verified) {
    const same = old && old.fp === fp;
    pins[f.profile.username] = { fp, verified: verified || (same && old.verified) || false, pq: (same && old.pq) || false };
    f.pqStrict = pins[f.profile.username].pq;
    await S.store.set('pins', pins);
  }
}

function removeFriendLocal(f) {
  if (S.call && S.call.f === f) endCall(false, 'ended');
  S.friends.delete(f.profile.username);
  closeLinks(f);
  const chat = S.chats.get(f.profile.username);
  if (chat) closeChat(chat);
}

function renderContacts() {
  const box = $('#contacts');
  const q = $('#search').value.trim().toLowerCase();
  box.textContent = '';
  const all = [...S.friends.values()].sort((a, b) => a.profile.displayName.localeCompare(b.profile.displayName));
  if (!all.length && !S.groups.size && !S.me) {
    box.append(h('div', { class: 'empty', text: 'La lista degli amici arriva appena il server risponde.' }));
    return;
  }
  if (!all.length && !S.groups.size) {
    box.append(h('div', { class: 'empty' }, 'Non hai ancora amici.', h('br'), 'Clicca su “➕ Amico” per creare un link d\'invito e mandalo a chi vuoi.'));
    updateTitle();
    return;
  }
  const match = (f) => !q || f.profile.displayName.toLowerCase().includes(q) || f.profile.username.includes(q);
  const gmatch = (g) => !q || normalize(g.profile.displayName).includes(normalize(q)) || g.view.members.some((x) => normalize(x.displayName).includes(normalize(q)));
  const groups = [
    ['Gruppi', [...S.groups.values()].filter(gmatch).sort((a, b) => a.profile.displayName.localeCompare(b.profile.displayName))],
    ['Online', all.filter((f) => f.profile.online && match(f))],
    ['Offline', all.filter((f) => !f.profile.online && match(f))],
  ].filter(([name, list]) => name !== 'Gruppi' || S.groups.size);
  for (const [name, list] of groups) {
    const collapsed = localStorage.getItem('trillo.collapse.' + name) === '1';
    const title = h('div', { class: 'group-title' + (collapsed ? ' collapsed' : ''), text: `${name} (${list.length})` });
    title.addEventListener('click', () => {
      localStorage.setItem('trillo.collapse.' + name, collapsed ? '0' : '1');
      renderContacts();
    });
    box.append(title);
    if (collapsed) continue;
    for (const f of list) {
      const av = h('div', { class: 'avatar small' + (f.isGroup ? ' group' : ''), dataset: { status: f.profile.status } });
      paintAvatar(av, f.profile.username, f.profile.displayName);
      const status = !f.isGroup && f.profile.online && f.profile.status !== 'online' ? ` (${STATUS_LABEL[f.profile.status]})` : '';
      box.append(
        h(
          'div',
          { class: 'contact' + (f.profile.online ? '' : ' offline'), tabindex: 0, onclick: () => openChat(f), onkeydown: (e) => e.key === 'Enter' && openChat(f) },
          av,
          h('div', { class: 'c-text' }, h('div', { class: 'c-name', text: f.profile.displayName + status }), h('div', { class: 'c-psm', text: f.profile.psm || '' })),
          f.unread ? h('span', { class: 'badge', text: String(f.unread) }) : null
        )
      );
    }
  }
  updateTitle();
}

function updateTitle() {
  const n = [...S.friends.values(), ...S.groups.values()].reduce((a, f) => a + f.unread, 0);
  document.title = n ? `(${n}) Trillo Messenger` : 'Trillo Messenger';
}

// ======================================================================= inviti
async function createInvite() {
  try {
    const res = await request({ t: 'invite-create' });
    const fp = await C.fingerprint(S.me.publicKey);
    const link = `${location.origin}${BASE}#invite=${res.token}.${fp}`;
    modal('Aggiungi un amico', (body) => {
      const input = h('input', { class: 'link-box', readonly: true, value: link });
      body.append(
        h('p', { text: 'Manda questo link alla persona che vuoi aggiungere. Funziona una sola volta e scade tra 7 giorni.' }),
        input,
        h('p', { class: 'hint', text: 'Chiunque abbia il link può diventare tuo amico: mandalo solo a chi vuoi tu. Il link contiene anche l\'impronta della tua chiave, così chi lo apre può verificare che sei proprio tu.' }),
        h(
          'div',
          { class: 'actions' },
          navigator.share ? h('button', { class: 'btn', text: 'Condividi...', onclick: () => navigator.share({ title: 'Trillo Messenger', text: 'Aggiungimi su Trillo!', url: link }).catch(() => {}) }) : null,
          h('button', {
            class: 'btn primary',
            text: 'Copia link',
            onclick: async (e) => {
              try {
                await navigator.clipboard.writeText(link);
              } catch {
                input.select();
                document.execCommand('copy');
              }
              e.target.textContent = 'Copiato ✓';
            },
          })
        )
      );
      setTimeout(() => input.select(), 50);
    });
  } catch (e) {
    toast('Errore', e.message);
  }
}

async function processInvite() {
  const inv = S.invite;
  S.invite = null;
  sessionStorage.removeItem('trillo.invite');
  let info;
  try {
    info = await request({ t: 'invite-info', token: inv.token });
  } catch (e) {
    return toast('Invito', e.message);
  }
  if (info.error) return modal('Invito', (b) => b.append(h('p', { text: info.error })));
  const from = info.from;
  if (from.username === me()) return modal('Invito', (b) => b.append(h('p', { text: 'Questo è un tuo invito: mandalo a un amico!' })));
  if (S.friends.has(from.username)) return modal('Invito', (b) => b.append(h('p', { text: `Tu e ${from.displayName} siete già amici.` })));
  const fp = await C.fingerprint(from.publicKey);
  if (fp !== inv.fp) {
    return modal('Invito bloccato', (b) =>
      b.append(h('p', { class: 'warn-text', text: 'La chiave ricevuta dal server non corrisponde a quella nel link.' }), h('p', { text: 'Qualcuno potrebbe aver manomesso l\'invito. Chiedi al tuo amico un nuovo link.' }))
    );
  }
  modal('Nuovo invito', (body, close) => {
    body.append(
      h('p', {}, h('b', { text: from.displayName }), ` (@${from.username}) vuole aggiungerti alla sua lista amici.`),
      h('p', { class: 'ok-text', text: '✓ Impronta della chiave verificata' }),
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'btn', text: 'Ignora', onclick: close }),
        h('button', {
          class: 'btn primary',
          text: 'Accetta',
          onclick: async () => {
            close();
            try {
              const res = await request({ t: 'invite-accept', token: inv.token });
              if (res.error) throw new Error(res.error);
              await upsertFriend(res.friend, { quiet: true });
              snapshotSoon();
              const f = S.friends.get(res.friend.username);
              await checkPin(f, true);
              renderContacts();
              await systemMessage(f, `Tu e ${f.profile.displayName} ora siete amici.`);
              openChat(f);
            } catch (e) {
              toast('Invito', e.message);
            }
          },
        })
      )
    );
  });
}

// ======================================================================= P2P
// Un amico puo' essere online su piu' dispositivi, e il server inoltra ogni segnale a
// tutti: teniamo quindi un collegamento per ciascun dispositivo (f.links), e i segnali
// dicono da quale dispositivo arrivano e a quale sono diretti.
//
// Si comincia con un "hello" a tutti i dispositivi dell'amico. A fare l'offerta e' sempre
// lo stesso lato (isOfferer): l'altro, a un hello, risponde con il proprio. Un collegamento
// nasce solo da un segnale ricevuto, quindi verso un dispositivo sparito non si riprova.
const isOfferer = (f) => me() < f.profile.username;
const openLinks = (f) => [...f.links.values()].filter((l) => l.isOpen);
const isDirect = (f) => openLinks(f).length > 0;

function sayHello(f, to) {
  if (!S.stopped && !S.bg) sendSignal(f, { hello: true, have: [...f.links.keys()], to });
}

function createLink(f, device) {
  const link = new PeerLink({
    polite: !isOfferer(f),
    passive: !isOfferer(f),
    iceServers: S.iceServers,
    sendSignal: (payload) => sendSignal(f, { ...payload, to: device, toSid: link.remoteSid }),
  });
  link.device = device;
  f.links.set(device, link);
  link.addEventListener('open', () => {
    f.retries.delete(device);
    updateChatHeader(f);
    offerWaitingFiles(f).catch((e) => console.warn('file in attesa', e));
  });
  link.addEventListener('close', () => {
    // close() e la chiusura del canale possono avvisare entrambi: conta la prima volta
    if (f.links.get(device) !== link) return;
    f.links.delete(device);
    if (!link.closed) link.close();
    onLinkLost(f, link);
    updateChatHeader(f);
    retryLater(f, device);
  });
  link.addEventListener('state', (e) => {
    if (e.detail === 'failed') link.close();
    updateChatHeader(f);
  });
  link.addEventListener('stuck', () => link.close());
  link.addEventListener('message', (e) => onWire(f, e.detail, link));
  link.addEventListener('chunk', (e) => onChunk(f, e.detail, link));
  link.addEventListener('track', (e) => onTrack(f, e.detail, link));
  return link;
}

// Chiude un collegamento per sostituirlo o perche' l'amico non c'e' piu': niente nuovi tentativi.
function dropLink(f, link) {
  f.links.delete(link.device);
  link.close();
  onLinkLost(f, link);
}
function closeLinks(f) {
  for (const link of [...f.links.values()]) dropLink(f, link);
  f.devices.clear();
  f.retries.clear();
  updateChatHeader(f);
}

function onLinkLost(f, link) {
  const call = S.call;
  if (call && call.f === f && (call.link ? call.link === link : !isDirect(f))) endCall(false, 'lost');
  for (const [id, t] of f.incoming) {
    if (t.link ? t.link !== link : isDirect(f)) continue;
    f.incoming.delete(id);
    failTransfer(t.msgId);
  }
  for (const [id, out] of f.outgoing) {
    if (isDirect(f) && out.link !== link) continue;
    out.settled = true;
    if (!isDirect(f)) f.outgoing.delete(id);
    failTransfer(out.msgId);
  }
}

// Collegamento perso o mai riuscito: chiediamo a quel dispositivo se c'e' ancora, con
// attese crescenti (3 s, 6 s, ... fino a circa 3 minuti). Se non c'e', nessuno risponde.
function retryLater(f, device) {
  const n = f.retries.get(device) || 0;
  f.retries.set(device, n + 1);
  setTimeout(() => {
    if (S.friends.get(f.profile.username) !== f || !f.retries.has(device) || f.links.has(device) || f.profile.bg) return;
    f.devices.delete(device); // torna nell'elenco appena si fa vivo
    sayHello(f, device);
  }, 3000 * 2 ** Math.min(n, 6));
}

// Un segnale alla volta: la cifratura e' asincrona ma l'ordine di partenza conta.
function sendSignal(f, payload) {
  f.signals = f.signals
    .then(async () => {
      const data = await sealFor(f, { ...payload, dev: DEVICE }, `sig:${me()}>${f.profile.username}`);
      wsSend({ t: 'signal', to: f.profile.username, data });
    })
    .catch((e) => console.warn('invio segnale', e));
  return f.signals;
}

async function onSignal(from, data) {
  const f = S.friends.get(from);
  if (!f || S.stopped || S.bg) return;
  let p;
  try {
    p = await openFrom(f, data, `sig:${from}>${me()}`);
  } catch {
    return console.warn('segnale non autentico scartato');
  }
  if (typeof p.dev !== 'string' || (p.to && p.to !== DEVICE)) return;
  let link = f.links.get(p.dev);
  if (!link && f.links.size >= MAX_DEVICES) return;

  if (p.hello) {
    f.devices.add(p.dev);
    // Per noi e' aperto ma l'altro lato non ce l'ha piu': va rifatto.
    if (link && link.isOpen && !(p.have || []).includes(DEVICE)) {
      dropLink(f, link);
      link = null;
    }
    if (link) return;
    if (isOfferer(f)) createLink(f, p.dev);
    else sayHello(f, p.dev);
    return;
  }

  const firstOffer = !p.toSid && p.description && p.description.type === 'offer';
  if (firstOffer && !isOfferer(f) && (!link || link.remoteSid !== p.sid)) {
    if (link) dropLink(f, link);
    link = createLink(f, p.dev);
    f.devices.add(p.dev);
  }
  // Residui di un collegamento precedente: ignorati.
  if (!link || (p.toSid && p.toSid !== link.sid) || (link.remoteSid && link.remoteSid !== p.sid)) return;
  link.remoteSid = p.sid;
  link.handleSignal(p);
}

const FRAG = 60000;
function sendWire(link, sealed) {
  if (sealed.length <= FRAG) return link.send(JSON.stringify({ s: sealed }));
  const id = C.randomId();
  const n = Math.ceil(sealed.length / FRAG);
  for (let i = 0; i < n; i++) link.send(JSON.stringify({ fr: id, i, n, d: sealed.slice(i * FRAG, (i + 1) * FRAG) }));
  return true;
}

function onWire(f, str, link) {
  let w;
  try {
    w = JSON.parse(str);
  } catch {
    return;
  }
  if (w.s) return onIncoming(f.profile.username, w.s, 'p2p', link);
  if (w.fr) {
    let parts = f.frags.get(w.fr);
    if (!parts) f.frags.set(w.fr, (parts = []));
    parts[w.i] = w.d;
    if (parts.filter(Boolean).length === w.n) {
      f.frags.delete(w.fr);
      onIncoming(f.profile.username, parts.join(''), 'p2p', link);
    }
  }
}

// Tipi di messaggio per cui chi riceve, se non ha l'app davanti, riceve una notifica push.
// Al server arriva solo il tipo (messaggio, trillo, ...), mai il contenuto.
const PUSH_KIND = { msg: 'msg', nudge: 'nudge', voice: 'voice', 'meet-invite': 'meet' };

// Invia un oggetto cifrato: diretto a tutti i dispositivi collegati in P2P (o solo a
// "link"), e tramite la coda del server (se consentito) quando non ce n'e' nessuno o
// qualcuno non e' raggiungibile in diretta. I doppioni li scarta chi riceve, dall'id.
// Restituisce 'p2p', 'relay' o false.
async function sendPayload(f, obj, { p2pOnly = false, link = null } = {}) {
  const sealed = await sealFor(f, obj, `${me()}>${f.profile.username}`);
  const notify = PUSH_KIND[obj.k];
  const links = link ? [link].filter((l) => l.isOpen) : openLinks(f);
  for (const l of links) sendWire(l, sealed);
  const direct = links.length > 0;
  if (p2pOnly) return direct && 'p2p';
  if (direct && [...f.devices].every((d) => f.links.get(d)?.isOpen)) {
    if (notify) wsSend({ t: 'notify', to: f.profile.username, kind: notify });
    return 'p2p';
  }
  const relayed = wsSend({ t: 'relay', to: f.profile.username, id: obj.id || C.randomId(), data: sealed, notify });
  return direct ? 'p2p' : relayed && 'relay';
}

async function onIncoming(from, sealed, via, link) {
  const f = S.friends.get(from);
  if (!f) return;
  let p;
  try {
    p = await openFrom(f, sealed, `${from}>${me()}`);
  } catch {
    return console.warn('messaggio non decifrabile scartato');
  }
  switch (p.k) {
    case 'msg':
    case 'nudge':
    case 'voice': {
      const msg = { id: p.id, peer: from, dir: 'in', ts: p.ts, type: p.k === 'msg' ? 'text' : p.k, text: p.text };
      if (p.k === 'voice') {
        msg.blob = C.b64ToBlob(p.data, p.mime);
        msg.duration = p.duration;
      }
      sendPayload(f, { k: 'ack', ids: [p.id] });
      if (await S.store.addMessage(msg)) onNewIncoming(f, msg);
      break;
    }
    case 'ack':
      for (const id of p.ids || []) {
        leaveOutbox(id);
        const msg = await S.store.getMessage(id);
        if (msg && msg.dir === 'out' && msg.status !== 'delivered') setStatus(msg, 'delivered');
      }
      break;
    case 'typing':
      showTyping(f);
      break;
    case 'file-offer': {
      if (via !== 'p2p') return;
      const msg = { id: p.id, peer: from, dir: 'in', ts: p.ts, type: 'file', name: String(p.name).slice(0, 200), size: p.size, mime: p.mime || 'application/octet-stream', transfer: p.transfer, status: 'offered' };
      if (await S.store.addMessage(msg)) onNewIncoming(f, msg);
      break;
    }
    case 'file-accept': {
      const out = f.outgoing.get(p.id);
      if (out && link) sendFileData(f, out, link);
      break;
    }
    case 'file-reject': {
      // resta disponibile: puo' ancora accettarlo da un altro dispositivo
      const out = f.outgoing.get(p.id);
      if (out && !out.link) out.settled = true;
      const msg = await S.store.getMessage(p.id);
      if (msg && msg.status === 'offered') setStatus(msg, 'rejected');
      break;
    }
    case 'call':
      if (link) onCallSignal(f, p, link);
      break;
    case 'react':
      await applyReaction(from, from, p);
      break;
    case 'del':
      await applyDelete(f, from, p);
      break;
    case 'meet-invite': {
      if (!validMeetUrl(p.url)) return;
      const msg = { id: p.id, peer: from, dir: 'in', ts: p.ts, type: 'meet', url: p.url };
      sendPayload(f, { k: 'ack', ids: [p.id] });
      if (await S.store.addMessage(msg)) onNewIncoming(f, msg);
      break;
    }
  }
}

// Durante la consegna della coda i messaggi si annunciano (suono, avviso, finestra) solo
// alla fine: quelli che il mittente ha gia' cancellato non devono comparire nemmeno un attimo.
async function holdNews(deliver) {
  if (S.held) return deliver();
  const held = (S.held = []);
  try {
    await deliver();
  } finally {
    S.held = null;
    for (const [f, msg] of held) {
      const now = await S.store.getMessage(msg.id);
      if (now && !now.deleted) await onNewIncoming(f, now);
    }
  }
}

async function onNewIncoming(f, msg) {
  if (S.held) return S.held.push([f, msg]);
  const chat = S.chats.get(f.profile.username);
  const wide = matchMedia('(min-width: 721px)').matches;
  if (!chat && wide) openChat(f, { background: true });
  const c = S.chats.get(f.profile.username);
  if (c) {
    appendMessage(c, msg);
    clearTyping(f);
  }
  const focusedHere = c && document.hasFocus() && c.el.classList.contains('focused') && !c.el.classList.contains('minimized');
  if (!focusedHere) {
    f.unread++;
    renderContacts();
  }
  if (msg.type === 'nudge') {
    sounds.play('nudge');
    if (c) shake(c.el);
    shake($('#main'));
    if (navigator.vibrate) navigator.vibrate([100, 50, 100, 50, 200]);
  } else sounds.play('message');
  let preview = msg.type === 'text' ? msg.text : msg.type === 'nudge' ? 'ti ha mandato un trillo!' : msg.type === 'voice' ? '🎤 Messaggio vocale' : msg.type === 'meet' ? '👥 ti invita a una riunione' : '📎 ' + msg.name;
  if (f.isGroup) preview = `${msg.fromName || msg.from}: ${preview}`;
  if (msg.type === 'meet') sounds.play('ring');
  if (!focusedHere) {
    if (document.hidden) f.note = { id: msg.id, n: notify(f.profile.displayName, preview, f) };
    else if (!c || !wide) toast(f.profile.displayName, preview, () => openChat(f));
  }
}

async function setStatus(msg, status) {
  msg.status = status;
  if (!(await S.store.updateMessage(msg))) return false; // cancellato nel frattempo
  refreshMessage(msg);
  return true;
}

async function systemMessage(f, text) {
  const msg = { id: C.randomId(), peer: f.profile.username, dir: 'sys', ts: Date.now(), type: 'system', text };
  await S.store.addMessage(msg);
  const c = S.chats.get(f.profile.username);
  if (c) appendMessage(c, msg);
}

// ======================================================================= coda in uscita
// Un messaggio in uscita resta in S.outbox (e in IndexedDB, kv "outbox") finche' non e'
// consegnato in P2P o confermato dal server. Nella coda c'e' solo l'id: contenuto e stato
// stanno nel messaggio, che al momento dell'invio viene riletto e cifrato di nuovo. Se nel
// frattempo e' stato cancellato, non parte. Rispedire e' innocuo: chi riceve scarta i doppioni.
// "waiting" = aspetta il server (o, per i file a due, che l'amico sia collegato in diretta).
const UNSENT = ['sending', 'waiting'];
const CONFIRM_TIMEOUT = 30000;

function saveOutbox() {
  return S.store.set('outbox', [...S.outbox]).catch((e) => console.warn('coda in uscita', e));
}
function enterOutbox(id) {
  if (S.outbox.includes(id)) return;
  S.outbox.push(id);
  return saveOutbox();
}
function leaveOutbox(id) {
  const i = S.outbox.indexOf(id);
  if (i < 0) return;
  S.outbox.splice(i, 1);
  return saveOutbox();
}

// Collegamento perso: cio' che il server non ha confermato torna in attesa.
async function parkOutbox() {
  for (const id of [...S.outbox]) {
    const msg = await S.store.getMessage(id);
    if (!msg || msg.status !== 'sending') continue;
    msg.tried = true; // forse era gia' partito: chi lo cancella deve avvisare anche l'altro lato
    await setStatus(msg, 'waiting');
  }
}

async function payloadOf(f, msg) {
  const base = { id: msg.id, ts: msg.ts };
  if (msg.type === 'text') return { k: 'msg', ...base, text: msg.text };
  if (msg.type === 'nudge') return { k: 'nudge', ...base };
  if (msg.type === 'voice') return { k: 'voice', ...base, mime: msg.blob.type, data: await C.blobToB64(msg.blob), duration: msg.duration };
  if (msg.type === 'file' && f.isGroup) return { k: 'file', ...base, name: msg.name, size: msg.size, mime: msg.mime, data: await C.blobToB64(msg.blob) };
  throw new Error('tipo non inviabile: ' + msg.type);
}

// Messaggio appena scritto. Finche' la coda non e' smaltita ci si accoda, cosi' l'ordine resta quello.
async function deliver(f, msg) {
  await enterOutbox(msg.id);
  if (!S.canSend && (f.isGroup || !isDirect(f))) {
    await setStatus(msg, 'waiting');
    // la coda puo' essersi svuotata mentre salvavamo lo stato
    if (S.canSend) S.serverQueue = S.serverQueue.then(flushOutbox).catch((e) => console.warn('coda in uscita', e));
    return;
  }
  await transmit(f, msg);
}

async function transmit(f, msg) {
  const obj = await payloadOf(f, msg);
  const now = await S.store.getMessage(msg.id);
  if (!now || !UNSENT.includes(now.status)) return leaveOutbox(msg.id); // cancellato nel frattempo
  const via = f.isGroup ? await sendGroupMessage(f, msg, obj) : await sendPayload(f, obj);
  if (via === 'p2p') {
    leaveOutbox(msg.id);
    await setStatus(msg, 'sent');
  } else if (via === 'relay') {
    // nessuna conferma: il collegamento puo' essere morto senza saperlo, lo verifichiamo
    setTimeout(() => S.canSend && S.outbox.includes(msg.id) && !S.ws.bufferedAmount && wakeConnection(), CONFIRM_TIMEOUT);
  } else if (!via) await setStatus(msg, 'waiting');
}

// Il server e' tornato (dopo ogni "state"): parte tutto, nell'ordine in cui e' stato scritto.
async function flushOutbox() {
  const done = new Set();
  let id;
  while (S.online && (id = S.outbox.find((x) => !done.has(x)))) {
    done.add(id);
    const msg = await S.store.getMessage(id);
    if (!msg || !UNSENT.includes(msg.status)) {
      leaveOutbox(id);
      continue;
    }
    const f = msg.peer.startsWith('g:') ? groupByPeer(msg.peer) : S.friends.get(msg.peer);
    if (!f) {
      // amicizia o gruppo finiti mentre eravamo senza server
      leaveOutbox(id);
      await setStatus(msg, 'failed');
      continue;
    }
    if (msg.type === 'file' && !f.isGroup) continue; // parte in diretta: offerWaitingFiles
    try {
      if ((await setStatus(msg, 'sending')) === false) leaveOutbox(id);
      else await transmit(f, msg);
    } catch (e) {
      console.warn('invio dalla coda', e);
      leaveOutbox(id);
      await setStatus(msg, 'failed');
    }
  }
  S.canSend = S.online;
}

// ======================================================================= invio
function convertEmoticons(text) {
  return text.replace(/(^|\s)(:-?\)|:-?\(|;-?\)|:-?D|:P|:p|:O|:o|:'\(|8\)|:@|<\/?3|\(y\)|\(n\))(?=\s|$)/g, (m, pre, tok) => pre + (EMOTICONS[tok] || tok));
}

async function sendText(f, text) {
  text = convertEmoticons(text.trim());
  if (!text) return;
  const msg = { id: C.randomId(), peer: f.profile.username, dir: 'out', ts: Date.now(), type: 'text', text, status: 'sending' };
  await S.store.addMessage(msg);
  appendMessage(S.chats.get(f.profile.username), msg);
  await deliver(f, msg);
}

async function sendNudge(f) {
  const chat = S.chats.get(f.profile.username);
  if (Date.now() - f.lastNudge < NUDGE_COOLDOWN) return systemMessage(f, 'Calma! Puoi mandare un trillo ogni pochi secondi.');
  f.lastNudge = Date.now();
  const msg = { id: C.randomId(), peer: f.profile.username, dir: 'out', ts: Date.now(), type: 'nudge', status: 'sending' };
  await S.store.addMessage(msg);
  appendMessage(chat, msg);
  shake(chat.el);
  sounds.play('nudge');
  await deliver(f, msg);
}

async function sendVoice(f, blob, duration) {
  const msg = { id: C.randomId(), peer: f.profile.username, dir: 'out', ts: Date.now(), type: 'voice', blob, duration, status: 'sending' };
  await S.store.addMessage(msg);
  appendMessage(S.chats.get(f.profile.username), msg);
  await deliver(f, msg);
}

async function offerFile(f, file) {
  if (f.isGroup) return sendGroupFile(f, file);
  if (file.size > MAX_FILE) return systemMessage(f, `“${file.name}” è troppo grande (massimo 500 MB).`);
  if (!file.size) return;
  const msg = { id: C.randomId(), peer: f.profile.username, dir: 'out', ts: Date.now(), type: 'file', name: file.name, size: file.size, mime: file.type || 'application/octet-stream', status: 'waiting', blob: file };
  await S.store.addMessage(msg);
  appendMessage(S.chats.get(f.profile.username), msg);
  await enterOutbox(msg.id);
  await offerWaitingFiles(f);
}

// I file a due viaggiano solo in diretta: quelli in attesa partono appena c'e' un collegamento P2P.
// Una chiamata alla volta, per non offrire due volte lo stesso file.
function offerWaitingFiles(f) {
  f.offers = (f.offers || Promise.resolve()).then(async () => {
    for (const id of [...S.outbox]) {
      if (!isDirect(f)) return;
      const msg = await S.store.getMessage(id);
      if (!msg || msg.peer !== f.profile.username || msg.type !== 'file' || msg.status !== 'waiting') continue;
      msg.transfer = crypto.getRandomValues(new Uint32Array(1))[0];
      f.outgoing.set(id, { msgId: id, transfer: msg.transfer, file: msg.blob });
      if (!(await setStatus(msg, 'offered'))) {
        f.outgoing.delete(id); // cancellato nel frattempo
        leaveOutbox(id);
        continue;
      }
      const offer = { k: 'file-offer', id, ts: msg.ts, name: msg.name, size: msg.size, mime: msg.mime, transfer: msg.transfer };
      if (await sendPayload(f, offer, { p2pOnly: true })) leaveOutbox(id);
      else {
        f.outgoing.delete(id);
        await setStatus(msg, 'waiting');
      }
    }
  }).catch((e) => console.warn('file in attesa', e));
  return f.offers;
}

// Ogni dispositivo dell'amico puo' accettare il file: lo mandiamo a chi l'ha chiesto.
async function sendFileData(f, out, link) {
  const msg = await S.store.getMessage(out.msgId);
  if (!msg || msg.deleted) return;
  out.link = link;
  out.settled = false;
  if (msg.status !== 'done') await setStatus(msg, 'sending');
  let last = 0;
  try {
    await link.sendFile(out.transfer, out.file, (p) => {
      if (out.cancelled) return false;
      if (p - last > 0.01 || p === 1) {
        last = p;
        S.progress.set(msg.id, p);
        refreshProgress(msg.id);
      }
    });
    out.settled = true;
    S.progress.delete(msg.id);
    await setStatus(msg, 'done');
  } catch {
    out.settled = true;
    failTransfer(msg.id);
  }
}

async function acceptFile(f, msg) {
  if (!isDirect(f)) return setStatus(msg, 'failed');
  f.incoming.set(msg.transfer, { msgId: msg.id, size: msg.size, chunks: [], received: 0, last: 0 });
  if (!(await setStatus(msg, 'receiving'))) return f.incoming.delete(msg.transfer);
  await sendPayload(f, { k: 'file-accept', id: msg.id }, { p2pOnly: true });
}

async function rejectFile(f, msg) {
  await setStatus(msg, 'rejected');
  await sendPayload(f, { k: 'file-reject', id: msg.id }, { p2pOnly: true });
}

async function onChunk(f, { transfer, data }, link) {
  const t = f.incoming.get(transfer);
  if (!t) return;
  t.link = link;
  t.chunks.push(data);
  t.received += data.byteLength;
  const p = t.received / t.size;
  if (p - t.last > 0.01) {
    t.last = p;
    S.progress.set(t.msgId, p);
    refreshProgress(t.msgId);
  }
  if (t.received >= t.size) {
    f.incoming.delete(transfer);
    S.progress.delete(t.msgId);
    const msg = await S.store.getMessage(t.msgId);
    if (!msg || msg.deleted) return;
    msg.blob = new Blob(t.chunks, { type: msg.mime });
    if (!(await setStatus(msg, 'done'))) return;
    sounds.play('message');
  }
}

async function failTransfer(msgId) {
  S.progress.delete(msgId);
  const msg = await S.store.getMessage(msgId);
  if (msg && ['offered', 'sending', 'receiving'].includes(msg.status)) setStatus(msg, 'failed');
}

// ======================================================================= finestre di chat
function openChat(f, { background = false } = {}) {
  const u = f.profile.username;
  let chat = S.chats.get(u);
  if (chat) {
    chat.el.classList.remove('minimized');
    if (!background) focusWindow(chat.el);
    markRead(f);
    return chat;
  }
  const el = $('#tpl-chat').content.firstElementChild.cloneNode(true);
  chat = { f, el, urls: [], typingTimer: null, rec: null };
  S.chats.set(u, chat);
  const n = S.chats.size - 1;
  el.style.left = Math.min(370 + n * 30, Math.max(0, innerWidth - 480)) + 'px';
  el.style.top = Math.min(30 + n * 30, Math.max(0, innerHeight - 580)) + 'px';
  $('#desktop').append(el);
  makeDraggable(el);
  el.addEventListener('pointerdown', () => {
    focusWindow(el);
    markRead(f);
  });

  $('.close', el).addEventListener('click', () => closeChat(chat));
  $('.minimize', el).addEventListener('click', () => el.classList.toggle('minimized'));
  const ta = $('textarea', el);
  const form = $('.composer', el);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = ta.value;
    ta.value = '';
    sendText(f, text);
    $('.emoji-panel', el).hidden = true;
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  let lastTyping = 0;
  ta.addEventListener('input', () => {
    if (!f.isGroup && Date.now() - lastTyping > 3000 && ta.value) {
      lastTyping = Date.now();
      sendPayload(f, { k: 'typing' }, { p2pOnly: true });
    }
  });
  const fileInput = $('.file-input', el);
  fileInput.addEventListener('change', () => {
    for (const file of fileInput.files) offerFile(f, file);
    fileInput.value = '';
  });
  // trascina un file dentro la finestra
  el.addEventListener('dragover', (e) => e.preventDefault());
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    for (const file of e.dataTransfer.files) offerFile(f, file);
  });

  const emojiPanel = $('.emoji-panel', el);
  for (const em of EMOJI)
    emojiPanel.append(
      h('button', {
        type: 'button',
        text: em,
        onclick: () => {
          const pos = ta.selectionStart ?? ta.value.length;
          ta.value = ta.value.slice(0, pos) + em + ta.value.slice(pos);
          ta.focus();
          ta.selectionStart = ta.selectionEnd = pos + em.length;
        },
      })
    );

  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    const act = b.dataset.act;
    if (act === 'nudge') sendNudge(f);
    else if (act === 'file') fileInput.click();
    else if (act === 'emoji') emojiPanel.hidden = !emojiPanel.hidden;
    else if (act === 'voice') toggleRecording(chat, b);
    else if (act === 'video' || act === 'audio') startCall(f, act === 'video');
    else if (act === 'info') (f.isGroup ? showGroupInfo(f) : showFriendInfo(f));
    else if (act === 'search') openSearch({ peer: f.profile.username });
    else if (act === 'react') showReactionPicker(chat, b);
    else if (act === 'delete') askDelete(chat, b.dataset.id);
    else if (act === 'meet') createMeeting(f);
  });

  if (f.isGroup) for (const act of ['video', 'audio', 'meet', 'nudge']) $(`.chat-tools [data-act=${act}]`, el).hidden = true;
  updateChatHeader(f);
  chat.loaded = loadHistory(chat);
  if (!background) {
    focusWindow(el);
    if (matchMedia('(min-width: 721px)').matches) ta.focus();
  }
  markRead(f);
  return chat;
}

async function loadHistory(chat, limit = chat.full ? Infinity : 200) {
  const msgs = await S.store.history(chat.f.profile.username, limit);
  const box = $('.messages', chat.el);
  // i messaggi arrivati nel frattempo sono gia' nel DB: ridisegniamo da zero
  box.textContent = '';
  for (const m of msgs) appendMessage(chat, m, false);
  box.scrollTop = box.scrollHeight;
}

function closeChat(chat) {
  if (S.call && S.call.f === chat.f) endCall(true, 'ended');
  if (chat.rec) chat.rec.cancel();
  for (const u of chat.urls) URL.revokeObjectURL(u);
  chat.el.remove();
  S.chats.delete(chat.f.profile.username);
}

function markRead(f) {
  if (f.unread) {
    f.unread = 0;
    renderContacts();
  }
}

function focusWindow(el) {
  document.querySelectorAll('.window.focused').forEach((w) => w !== el && w.classList.remove('focused'));
  el.classList.add('focused');
  el.style.zIndex = ++S.z;
}

function makeDraggable(el) {
  const bar = $('.titlebar', el);
  bar.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button') || matchMedia('(max-width: 720px)').matches) return;
    const sx = e.clientX - el.offsetLeft;
    const sy = e.clientY - el.offsetTop;
    bar.setPointerCapture(e.pointerId);
    const move = (ev) => {
      el.style.left = Math.max(-el.offsetWidth + 80, Math.min(innerWidth - 80, ev.clientX - sx)) + 'px';
      el.style.top = Math.max(0, Math.min(innerHeight - 40, ev.clientY - sy)) + 'px';
    };
    const up = () => {
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
  });
}

function shake(el) {
  el.classList.remove('shake');
  void el.offsetWidth;
  el.classList.add('shake');
  setTimeout(() => el.classList.remove('shake'), 800);
}

const NO_SERVER = '📴 senza server: i messaggi partiranno da soli';
function updateChatHeader(f) {
  const chat = S.chats.get(f.profile.username);
  if (!chat) return;
  const el = chat.el;
  const p = f.profile;
  if (f.isGroup) return updateGroupHeader(f, chat);
  $('.title', el).textContent = `${p.displayName} - Conversazione`;
  $('.titlebar', el).dataset.status = p.status;
  $('.peer-name', el).textContent = `${p.displayName} <${p.username}> (${STATUS_LABEL[p.status] || 'Offline'})`;
  $('.peer-psm', el).textContent = p.psm || '';
  const av = $('.avatar', el);
  paintAvatar(av, p.username, p.displayName);
  av.dataset.status = p.status;
  const direct = isDirect(f);
  const ls = $('.link-state', el);
  ls.textContent = (direct ? '🔒 diretto P2P' : p.online && p.bg ? '🔒 app in background: via server, con notifica' : p.online ? '🔒 via server (cifrato)' : '🔒 offline: messaggi in coda') + (f.key2 ? ' · 🛡️ PQ' : '');
  if (!direct && !S.online) ls.textContent = NO_SERVER;
  ls.className = 'link-state' + (direct ? ' p2p' : '');
  ls.title = direct
    ? 'Connessione diretta tra i vostri browser, cifrata end-to-end'
    : 'I messaggi sono cifrati end-to-end e il server li conserva solo finché non vengono consegnati';
  if (f.key2) ls.title += '. Cifratura ibrida post-quantistica (P-256 + ML-KEM-768).';
  $('[data-act=file]', el).title = direct ? 'Invia file' : 'Invia file: parte appena siete collegati in diretta';
  // le chiamate partono anche verso chi ha l'app in background: lo facciamo squillare con una notifica
  for (const act of ['video', 'audio']) $(`[data-act=${act}]`, el).disabled = !direct && !(p.online && p.bg);
}

function showTyping(f) {
  const chat = S.chats.get(f.profile.username);
  if (!chat) return;
  const t = $('.typing', chat.el);
  t.textContent = `${f.profile.displayName} sta scrivendo...`;
  t.hidden = false;
  clearTimeout(chat.typingTimer);
  chat.typingTimer = setTimeout(() => (t.hidden = true), 4500);
}
function clearTyping(f) {
  const chat = S.chats.get(f.profile.username);
  if (chat) $('.typing', chat.el).hidden = true;
}

// ----------------------------------------------------------------- rendering messaggi
const TICKS = { waiting: '⏳ in attesa del server', sending: '…', sent: '✓', queued: '🕓 in coda sul server', delivered: '✓✓', failed: '⚠️ non inviato' };
const GROUP_TICKS = { waiting: '⏳ in attesa del server', sending: '…', sent: '✓', failed: '⚠️ non inviato' };
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
const fmtSize = (n) => (n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB');
const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

function linkify(text) {
  const frag = document.createDocumentFragment();
  for (const part of text.split(/(https?:\/\/[^\s<>"]+)/g)) {
    if (/^https?:\/\//.test(part)) frag.append(h('a', { href: part, target: '_blank', rel: 'noopener noreferrer', text: part }));
    else if (part) frag.append(part);
  }
  return frag;
}

function buildMessage(chat, msg) {
  const f = chat.f;
  if (msg.type === 'system') return h('div', { class: 'msg system', dataset: { id: msg.id }, text: msg.text });
  if (msg.type === 'call') return h('div', { class: 'msg system', dataset: { id: msg.id }, text: `${msg.text} · ${fmtTime(msg.ts)}` });
  const out = msg.dir === 'out';
  const name = out ? S.me?.displayName || 'Tu' : f.isGroup ? memberName(f, msg.from, msg.fromName) : f.profile.displayName;
  const delBtn = h('button', { type: 'button', class: 'del-btn', title: 'Elimina', 'aria-label': 'Elimina', text: '🗑', dataset: { act: 'delete', id: msg.id } });
  if (msg.deleted) {
    const text = !out ? '🚫 Messaggio eliminato da chi l\'ha scritto' : msg.unsent ? '🚫 Hai eliminato questo messaggio · 🕓 per gli altri sparirà quando torna il server' : '🚫 Hai eliminato questo messaggio';
    return h('div', { class: `msg ${out ? 'out' : 'in'} deleted`, dataset: { id: msg.id } }, h('div', { class: 'who' }, out ? 'Tu:' : `${name}:`, h('span', { class: 'time', text: fmtTime(msg.ts) }), delBtn), h('div', { class: 'body', text }));
  }
  const tick = out && (msg.type !== 'file' || f.isGroup) ? h('span', { class: 'tick', text: (f.isGroup ? GROUP_TICKS : TICKS)[msg.status] || '' }) : null;
  const reactBtn = msg.type !== 'nudge' ? h('button', { type: 'button', class: 'react-btn', title: 'Reazione', text: '☺', dataset: { act: 'react', id: msg.id } }) : null;
  const who = h('div', { class: 'who' }, out ? 'Tu:' : `${name} dice:`, h('span', { class: 'time', text: fmtTime(msg.ts) }), tick, reactBtn, delBtn);
  const body = h('div', { class: 'body' });
  const wrap = h('div', { class: `msg ${out ? 'out' : 'in'} ${msg.type}`, dataset: { id: msg.id } }, who, body);
  const reactions = Object.entries(msg.reactions || {}).filter(([, who]) => who.length);
  if (reactions.length)
    wrap.append(
      h(
        'div',
        { class: 'reactions' },
        reactions.map(([em, who]) =>
          h('button', {
            type: 'button',
            class: 'reaction' + (who.includes(me()) ? ' mine' : ''),
            title: who.map((u) => (u === me() ? 'Tu' : f.isGroup ? memberName(f, u) : f.profile.displayName)).join(', '),
            text: `${em} ${who.length}`,
            onclick: () => toggleReaction(chat, msg.id, em),
          })
        )
      )
    );

  if (msg.type === 'text') body.append(linkify(msg.text));
  else if (msg.type === 'nudge') body.textContent = out ? '〰️ Hai mandato un trillo!' : `〰️ ${f.profile.displayName} ti ha mandato un trillo!`;
  else if (msg.type === 'voice') {
    const url = URL.createObjectURL(msg.blob);
    chat.urls.push(url);
    body.append(`🎤 Messaggio vocale (${fmtDur(msg.duration || 0)})`, h('audio', { controls: true, src: url, preload: 'metadata' }));
  } else if (msg.type === 'file') body.append(buildFileCard(chat, msg));
  else if (msg.type === 'meet')
    body.append(
      h(
        'div',
        { class: 'file-card' },
        h('div', { class: 'fname', text: out ? '👥 Hai invitato a una riunione' : `👥 ${f.profile.displayName} ti invita a una riunione` }),
        h('div', { class: 'factions' }, h('button', { class: 'btn small primary', type: 'button', text: out ? 'Riapri' : 'Partecipa', onclick: () => window.open(msg.url, '_blank') }))
      )
    );
  return wrap;
}

function buildFileCard(chat, msg) {
  const f = chat.f;
  const out = msg.dir === 'out';
  const card = h('div', { class: 'file-card' }, h('div', { class: 'fname', text: '📎 ' + msg.name }));
  const meta = h('div', { class: 'fmeta' });
  card.append(meta);
  const actions = h('div', { class: 'factions' });
  const labels = {
    waiting: f.isGroup ? '' : '⏳ Parte appena siete collegati in diretta',
    offered: out ? 'In attesa che venga accettato...' : 'Vuoi riceverlo?',
    sending: 'Invio in corso...',
    receiving: 'Ricezione in corso...',
    done: out ? 'Inviato ✓' : 'Ricevuto ✓',
    sent: 'Inviato ✓',
    rejected: out ? 'Rifiutato' : 'Hai rifiutato il file',
    failed: 'Trasferimento interrotto',
  };
  meta.textContent = `${fmtSize(msg.size)} · ${labels[msg.status] || ''}`;
  if (!f.isGroup && (msg.status === 'sending' || msg.status === 'receiving')) card.append(h('progress', { max: 1, value: S.progress.get(msg.id) || 0 }));
  if (!out && msg.status === 'offered') {
    actions.append(h('button', { class: 'btn small primary', type: 'button', text: 'Accetta', onclick: () => acceptFile(f, msg) }), h('button', { class: 'btn small', type: 'button', text: 'Rifiuta', onclick: () => rejectFile(f, msg) }));
  }
  if (msg.blob && (msg.status === 'done' || (f.isGroup && out && msg.status !== 'failed'))) {
    const url = URL.createObjectURL(msg.blob);
    chat.urls.push(url);
    if (/^image\/(png|jpe?g|gif|webp|avif)$/.test(msg.mime)) card.prepend(h('a', { href: url, download: msg.name }, h('img', { class: 'preview', src: url, alt: msg.name })));
    if (/^(audio|video)\//.test(msg.mime)) card.append(h(msg.mime.startsWith('audio') ? 'audio' : 'video', { controls: true, src: url, style: 'max-width:100%' }));
    actions.append(h('a', { class: 'btn small', href: url, download: msg.name, text: '⬇ Salva' }));
  }
  card.append(actions);
  return card;
}

function appendMessage(chat, msg, scroll = true) {
  if (!chat) return;
  const box = $('.messages', chat.el);
  if (box.querySelector(`[data-id="${CSS.escape(msg.id)}"]`)) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.append(buildMessage(chat, msg));
  if (scroll && (nearBottom || msg.dir === 'out')) box.scrollTop = box.scrollHeight;
}

function refreshMessage(msg) {
  const chat = S.chats.get(msg.peer || msg.gone);
  if (!chat) return;
  const old = $(`.messages [data-id="${CSS.escape(msg.id)}"]`, chat.el);
  if (!old) return;
  if (msg.deleted)
    for (const el of old.querySelectorAll('[src^="blob:"], [href^="blob:"]')) URL.revokeObjectURL(el.src || el.href);
  if (msg.peer) old.replaceWith(buildMessage(chat, msg));
  else old.remove();
}

function refreshProgress(msgId) {
  const el = document.querySelector(`[data-id="${CSS.escape(msgId)}"] progress`);
  if (el) el.value = S.progress.get(msgId) || 0;
}

// ======================================================================= messaggi vocali
async function toggleRecording(chat, btn) {
  if (chat.rec) return chat.rec.stop();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    return systemMessage(chat.f, 'Non riesco ad accedere al microfono.');
  }
  const type = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
  const rec = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 32000 } : undefined);
  const chunks = [];
  const started = Date.now();
  let cancelled = false;
  const ind = $('.rec-indicator', chat.el);
  const timeEl = $('.rec-time', chat.el);
  ind.hidden = false;
  btn.classList.add('recording');
  btn.title = 'Clicca per inviare il messaggio vocale';
  const timer = setInterval(() => {
    const s = (Date.now() - started) / 1000;
    timeEl.textContent = fmtDur(s);
    if (s >= MAX_VOICE_SEC) rec.stop();
  }, 250);
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.onstop = () => {
    clearInterval(timer);
    stream.getTracks().forEach((t) => t.stop());
    ind.hidden = true;
    timeEl.textContent = '0:00';
    btn.classList.remove('recording');
    btn.title = 'Messaggio vocale (clic per iniziare/finire)';
    chat.rec = null;
    const duration = (Date.now() - started) / 1000;
    if (!cancelled && duration > 0.5) sendVoice(chat.f, new Blob(chunks, { type: rec.mimeType || 'audio/webm' }), duration);
  };
  chat.rec = {
    stop: () => rec.state !== 'inactive' && rec.stop(),
    cancel: () => {
      cancelled = true;
      rec.state !== 'inactive' && rec.stop();
    },
  };
  rec.start(500);
}

// ======================================================================= chiamate
async function getMedia(video) {
  return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: video ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false });
}

async function startCall(f, video) {
  if (S.call) return toast('Chiamata', 'Hai già una chiamata in corso');
  if (!isDirect(f) && f.profile.online && f.profile.bg) {
    if (!(await ringAndWait(f, video))) return;
    if (S.call) return toast('Chiamata', 'Hai già una chiamata in corso');
  }
  if (!isDirect(f)) return systemMessage(f, `${f.profile.displayName} deve essere online per una chiamata.`);
  const chat = openChat(f);
  // squillano tutti i dispositivi dell'amico: link si sa solo quando uno risponde
  const call = (S.call = { f, chat, link: null, id: C.randomId(), video, dir: 'out', phase: 'ringing', local: null });
  showCallArea(call, 'Avvio...');
  try {
    call.local = await getMedia(video);
  } catch {
    S.call = null;
    hideCallArea(chat);
    return systemMessage(f, 'Non riesco ad accedere a microfono/videocamera.');
  }
  if (S.call !== call) return call.local.getTracks().forEach((t) => t.stop());
  $('.local-video', chat.el).srcObject = video ? call.local : null;
  showCallArea(call, `Chiamata a ${f.profile.displayName}...`);
  startRinging(call);
  call.timeout = setTimeout(() => S.call === call && call.phase === 'ringing' && endCall(true, 'noanswer'), 45000);
  sendPayload(f, { k: 'call', action: 'invite', callId: call.id, video }, { p2pOnly: true });
  // se l'amico ha la finestra nascosta, la notifica push lo avvisa (il server decide)
  wsSend({ t: 'notify', to: f.profile.username, kind: video ? 'video' : 'call' });
}

// L'amico ha Trillo in background sul telefono: gli mandiamo una notifica di chiamata
// e aspettiamo che apra l'app (allora si ricrea il collegamento P2P).
async function ringAndWait(f, video) {
  if (f.ringing) return false;
  f.ringing = true;
  try {
    openChat(f);
    let r;
    try {
      r = await request({ t: 'ring', to: f.profile.username, video }, 'ring-result');
    } catch {}
    if (!r || !r.pushed) {
      await systemMessage(f, `${f.profile.displayName} ha Trillo in background e non ha attivato le notifiche: non posso farlo squillare.`);
      return false;
    }
    await systemMessage(f, `📳 ${f.profile.displayName} ha Trillo in background: l'ho avvisato con una notifica, aspetto che apra l'app...`);
    sounds.play('ring');
    const until = Date.now() + 45000;
    while (Date.now() < until && !S.stopped) {
      if (isDirect(f)) return true;
      await new Promise((ok) => setTimeout(ok, 500));
    }
    await systemMessage(f, `${f.profile.displayName} non ha aperto l'app in tempo.`);
    return false;
  } finally {
    f.ringing = false;
  }
}

function onCallSignal(f, p, link) {
  const call = S.call;
  const reply = (action) => sendPayload(f, { k: 'call', action, callId: p.callId }, { p2pOnly: true, link });
  if (p.action === 'invite') {
    if (call) return reply('busy');
    const chat = openChat(f);
    const c = (S.call = { f, chat, link, id: p.callId, video: !!p.video, dir: 'in', phase: 'ringing', local: null });
    showCallArea(c, `${f.profile.displayName} ti sta chiamando${p.video ? ' (video)' : ''}...`);
    startRinging(c);
    c.timeout = setTimeout(() => S.call === c && c.phase === 'ringing' && endCall(false, 'missed'), 50000);
    if (document.hidden) notify(f.profile.displayName, p.video ? '📹 Videochiamata in arrivo' : '📞 Chiamata in arrivo', f);
    return;
  }
  if (!call || call.f !== f || call.id !== p.callId) {
    if (p.action === 'accept') reply('taken'); // ha risposto a una chiamata gia' chiusa
    return;
  }
  if (call.link && call.link !== link) {
    if (p.action === 'accept') reply('taken'); // ha gia' risposto un altro dispositivo
    return;
  }
  if (p.action === 'accept' && call.dir === 'out' && call.phase === 'ringing') {
    call.phase = 'active';
    call.link = link;
    stopOthers(call, link);
    if (link.remoteStream) onTrack(f, { stream: link.remoteStream }, link);
    stopRinging(call);
    clearTimeout(call.timeout);
    call.link.addMedia(call.local);
    activateCall(call);
  } else if (p.action === 'reject' || p.action === 'busy') {
    stopOthers(call, link);
    endCall(false, p.action === 'busy' ? 'busy' : 'rejected');
  } else if (p.action === 'taken') endCall(false, 'taken');
  else if (p.action === 'end') endCall(false, call.phase === 'ringing' && call.dir === 'in' ? 'missed' : 'ended');
}

// Un dispositivo dell'amico ha risposto o rifiutato: gli altri smettono di squillare.
function stopOthers(call, link) {
  for (const l of openLinks(call.f)) if (l !== link) sendPayload(call.f, { k: 'call', action: 'taken', callId: call.id }, { p2pOnly: true, link: l });
}

async function acceptCall(withVideo) {
  const call = S.call;
  if (!call || call.dir !== 'in' || call.phase !== 'ringing') return;
  stopRinging(call);
  clearTimeout(call.timeout);
  call.phase = 'connecting';
  showCallArea(call, 'Collegamento...');
  try {
    call.local = await getMedia(withVideo);
  } catch {
    try {
      call.local = await getMedia(false);
    } catch {
      sendPayload(call.f, { k: 'call', action: 'reject', callId: call.id }, { p2pOnly: true, link: call.link });
      return endCall(false, 'rejected', 'Non riesco ad accedere al microfono.');
    }
  }
  if (S.call !== call) return call.local.getTracks().forEach((t) => t.stop());
  $('.local-video', call.chat.el).srcObject = withVideo ? call.local : null;
  call.link.addMedia(call.local);
  call.phase = 'active';
  sendPayload(call.f, { k: 'call', action: 'accept', callId: call.id }, { p2pOnly: true, link: call.link });
  activateCall(call);
}

function activateCall(call) {
  call.started = Date.now();
  const status = $('.call-status', call.chat.el);
  call.ticker = setInterval(() => (status.textContent = `In chiamata con ${call.f.profile.displayName} · ${fmtDur((Date.now() - call.started) / 1000)}`), 1000);
  showCallArea(call, `In chiamata con ${call.f.profile.displayName}`);
}

function onTrack(f, { stream }, link) {
  // puo' arrivare prima dell'"accept": la riprendiamo quando si sa chi ha risposto
  link.remoteStream = stream;
  const call = S.call;
  if (!call || call.link !== link) return;
  const v = $('.remote-video', call.chat.el);
  if (v.srcObject !== stream) v.srcObject = stream;
  if (stream.getVideoTracks().length) call.chat.el.querySelector('.call-area').classList.remove('audio-only');
  v.play().catch(() => {});
}

function showCallArea(call, text) {
  keepAwake(true);
  const el = call.chat.el;
  const area = $('.call-area', el);
  area.hidden = false;
  area.classList.toggle('audio-only', !call.video);
  $('.call-status', area).textContent = text;
  const ctr = $('.call-controls', area);
  ctr.textContent = '';
  if (call.dir === 'in' && call.phase === 'ringing') {
    ctr.append(
      h('button', { type: 'button', text: call.video ? '📹 Rispondi' : '📞 Rispondi', onclick: () => acceptCall(call.video) }),
      call.video ? h('button', { type: 'button', text: '📞 Solo audio', onclick: () => acceptCall(false) }) : null,
      h('button', {
        type: 'button',
        class: 'danger',
        text: 'Rifiuta',
        onclick: () => {
          sendPayload(call.f, { k: 'call', action: 'reject', callId: call.id }, { p2pOnly: true, link: call.link });
          endCall(false, 'declined');
        },
      })
    );
  } else {
    const mic = h('button', { type: 'button', title: 'Microfono', text: '🎙️' });
    mic.onclick = () => {
      const t = call.local && call.local.getAudioTracks()[0];
      if (!t) return;
      t.enabled = !t.enabled;
      mic.classList.toggle('off', !t.enabled);
    };
    ctr.append(mic);
    if (call.local && call.local.getVideoTracks().length) {
      const cam = h('button', { type: 'button', title: 'Videocamera', text: '🎥' });
      cam.onclick = () => {
        const t = call.local.getVideoTracks()[0];
        t.enabled = !t.enabled;
        cam.classList.toggle('off', !t.enabled);
      };
      ctr.append(cam);
    }
    ctr.append(h('button', { type: 'button', class: 'danger', text: '⏹ Chiudi', onclick: () => endCall(true, call.phase === 'ringing' ? 'cancelled' : 'ended') }));
  }
}

function hideCallArea(chat) {
  keepAwake(false);
  const area = $('.call-area', chat.el);
  area.hidden = true;
  $('.remote-video', area).srcObject = null;
  $('.local-video', area).srcObject = null;
}

function startRinging(call) {
  sounds.play('ring');
  call.ringer = setInterval(() => sounds.play('ring'), 2200);
}
function stopRinging(call) {
  clearInterval(call.ringer);
}

async function endCall(notifyPeer, reason, extra) {
  const call = S.call;
  if (!call) return;
  S.call = null;
  stopRinging(call);
  clearTimeout(call.timeout);
  clearInterval(call.ticker);
  if (notifyPeer) sendPayload(call.f, { k: 'call', action: 'end', callId: call.id }, { p2pOnly: true, link: call.link }).catch(() => {});
  if (call.local) call.local.getTracks().forEach((t) => t.stop());
  if (call.link && !call.link.closed) call.link.removeMedia();
  for (const l of call.f.links.values()) l.remoteStream = null;
  if (S.chats.has(call.f.profile.username)) hideCallArea(call.chat);
  sounds.play('hangup');
  const kind = call.video ? 'Videochiamata' : 'Chiamata vocale';
  const dur = call.started ? ' · ' + fmtDur((Date.now() - call.started) / 1000) : '';
  const texts = {
    ended: `${call.video ? '📹' : '📞'} ${kind} terminata${dur}`,
    lost: `${call.video ? '📹' : '📞'} ${kind} interrotta: connessione persa${dur}`,
    noanswer: `📞 ${call.f.profile.displayName} non ha risposto`,
    rejected: `📞 ${kind} rifiutata`,
    declined: `📞 Hai rifiutato la ${kind.toLowerCase()}`,
    busy: `📞 ${call.f.profile.displayName} è già in un'altra chiamata`,
    missed: `📞 ${kind} persa da ${call.f.profile.displayName}`,
    cancelled: `📞 ${kind} annullata`,
    taken: `📞 ${kind} gestita da un altro dispositivo`,
  };
  const msg = { id: C.randomId(), peer: call.f.profile.username, dir: 'sys', ts: Date.now(), type: 'call', text: texts[reason] || texts.ended };
  await S.store.addMessage(msg);
  const chat = S.chats.get(call.f.profile.username);
  if (chat) appendMessage(chat, msg);
  if (extra) systemMessage(call.f, extra);
}

// ======================================================================= gruppi
// Un gruppo ha un proprietario (chi lo crea) e una chiave AES-256 per ogni
// "epoca". Il proprietario la mette in una busta per ogni membro, sigillata con
// la chiave della loro amicizia (ibrida post-quantistica quando attiva), e le
// deposita sul server: ogni dispositivo del membro la trova al collegamento,
// anche se era offline. I messaggi viaggiano cifrati con la chiave del gruppo
// nella coda del server, una copia per membro, cancellata alla consegna.
// Ogni cambio di membri o nome = nuova epoca = nuova chiave.
const gpeer = (gid) => 'g:' + gid;
const groupByPeer = (peer) => S.groups.get(peer.slice(2));
const envAad = (gid, epoch, owner, member) => `gk:${gid}:${epoch}:${owner}>${member}`;

function selfKey() {
  if (!S.selfKey) S.selfKey = C.deriveSelfKey(S.session.privateKey, me(), S.me.publicKey, S.session.pqSeed, S.me.pqPublicKey);
  return S.selfKey;
}

function memberName(g, u, fallback) {
  if (u === me()) return S.me?.displayName || 'Tu';
  const f = S.friends.get(u);
  if (f) return f.profile.displayName;
  const m = g.view.members.find((x) => x.username === u);
  return m ? m.displayName : fallback || u;
}

async function onGroupState(view) {
  let g = S.groups.get(view.gid);
  if (!g) {
    g = { isGroup: true, gid: view.gid, view, keys: new Map(), epochMembers: new Map(), info: null, pq: false, unread: 0, profile: { username: gpeer(view.gid), displayName: 'Gruppo', status: 'online', online: true, psm: '' } };
    S.groups.set(view.gid, g);
  }
  g.view = view;
  // apriamo le buste che non abbiamo ancora aperto (dalla piu' vecchia)
  for (const e of Object.keys(view.env).map(Number).sort((a, b) => a - b)) {
    if (g.keys.has(e)) continue;
    try {
      const { info, key, pq } = await openEnvelope(view, e, view.env[e]);
      g.keys.set(e, key);
      g.epochMembers.set(e, info.members);
      if (!g.info || e >= g.info.epoch) {
        g.info = info;
        g.pq = pq;
      }
    } catch (err) {
      console.warn('busta del gruppo non valida', view.gid, e, err.message);
    }
  }
  if (g.info) {
    g.profile.displayName = g.info.name;
    const names = (await S.store.get('convNames')) || {};
    if (names[g.profile.username] !== g.info.name) {
      names[g.profile.username] = g.info.name;
      await S.store.set('convNames', names);
    }
  }
  g.profile.psm = view.members.map((m) => (m.username === me() ? 'tu' : m.displayName)).join(', ');
  // qualcuno e' uscito: il proprietario genera subito una chiave nuova
  if (view.owner === me() && view.rekey && !g.rekeying) rekeyGroup(g).catch((e) => console.warn('rekey', e));
  await retryPending(view.gid);
  renderContacts();
  updateChatHeader(g);
}

async function openEnvelope(view, epoch, sealed) {
  const owner = view.owner;
  const aad = envAad(view.gid, epoch, owner, me());
  let p;
  if (owner === me()) {
    const sk = await selfKey();
    p = await C.open(sk.key, sealed, aad);
  } else {
    const f = S.friends.get(owner);
    if (!f) throw new Error('il proprietario non è tra gli amici');
    p = await openFrom(f, sealed, aad);
  }
  if (p.k !== 'group-key' || p.gid !== view.gid || p.epoch !== epoch || p.owner !== owner || !Array.isArray(p.members) || !p.members.includes(me()))
    throw new Error('contenuto inatteso');
  const raw = C.b64.dec(p.key);
  const key = await C.importGroupKey(raw);
  raw.fill(0);
  return { key, pq: C.sealedVersion(sealed) === 2, info: { epoch, name: String(p.name || 'Gruppo').slice(0, 64), members: p.members.map(String) } };
}

// Solo il proprietario: nuova chiave, una busta per membro (lui compreso, per i
// suoi altri dispositivi), poi il server aggiorna l'elenco e avvisa tutti.
async function publishGroup(type, gid, epoch, name, members) {
  const raw = C.newGroupKeyRaw();
  const payload = { k: 'group-key', gid, epoch, owner: me(), key: C.b64.enc(raw), name, members };
  raw.fill(0);
  const env = {};
  for (const u of members) {
    const aad = envAad(gid, epoch, me(), u);
    if (u === me()) {
      const sk = await selfKey();
      env[u] = await C.seal(sk.key, payload, aad, sk.version);
    } else {
      const f = S.friends.get(u);
      if (!f) throw new Error(`${u} non è più tra i tuoi amici`);
      env[u] = await sealFor(f, payload, aad);
    }
  }
  payload.key = null;
  const res = await request({ t: type, gid, epoch, members, env });
  if (res.error) throw new Error(res.error);
}

async function rekeyGroup(g, { name, members } = {}) {
  g.rekeying = true;
  try {
    // dopo un'uscita vale l'elenco del server (chi e' uscito non c'e' piu')
    members = members || g.view.members.map((m) => m.username).filter((u) => u === me() || S.friends.has(u));
    await publishGroup('group-update', g.gid, g.view.epoch + 1, name || g.info?.name || 'Gruppo', members);
  } finally {
    g.rekeying = false;
  }
}

async function onGroupRemoved(gid, closed) {
  const g = S.groups.get(gid);
  if (!g) return;
  await systemMessage(g, closed ? 'Il gruppo è stato chiuso.' : 'Non fai più parte di questo gruppo.');
  S.groups.delete(gid);
  const chat = S.chats.get(g.profile.username);
  if (chat) closeChat(chat);
  renderContacts();
  toast(g.profile.displayName, closed ? 'Il gruppo è stato chiuso' : 'Non fai più parte del gruppo');
}

async function sendGroupMessage(g, msg, obj) {
  const epoch = g.view.epoch;
  const key = g.keys.get(epoch);
  if (!key) {
    leaveOutbox(msg.id);
    await setStatus(msg, 'failed');
    await systemMessage(g, 'La chiave del gruppo non è ancora arrivata: riprova tra poco.');
    return 'failed';
  }
  const data = await C.sealGroup(key, g.gid, epoch, me(), obj);
  // notify: il server avvisa con una notifica push chi non ha l'app davanti
  const notify = obj.k === 'voice' ? 'voice' : 'msg';
  return wsSend({ t: 'group-relay', gid: g.gid, id: obj.id, data, notify }) && 'relay';
}

async function sendGroupFile(g, file) {
  if (file.size > MAX_GROUP_FILE) return systemMessage(g, `“${file.name}” è troppo grande per un gruppo (massimo 2 MB).`);
  if (!file.size) return;
  const msg = { id: C.randomId(), peer: g.profile.username, dir: 'out', ts: Date.now(), type: 'file', name: file.name, size: file.size, mime: file.type || 'application/octet-stream', status: 'sending', blob: file };
  await S.store.addMessage(msg);
  appendMessage(S.chats.get(g.profile.username), msg);
  await deliver(g, msg);
}

async function onGroupIncoming(it) {
  const g = S.groups.get(it.gid);
  const epoch = C.groupEpochOf(it.data);
  if (epoch === null) return;
  const key = g && g.keys.get(epoch);
  if (!key) return addPending(it);
  let p;
  try {
    p = await C.openGroup(key, it.gid, it.from, it.data);
  } catch {
    return console.warn('messaggio di gruppo non decifrabile scartato');
  }
  // il mittente deve far parte del gruppo secondo il proprietario, per quell'epoca
  if (!(g.epochMembers.get(epoch) || []).includes(it.from)) return console.warn('mittente fuori dal gruppo scartato');
  const base = { id: String(p.id), peer: g.profile.username, dir: 'in', from: it.from, fromName: memberName(g, it.from), ts: Number(p.ts) || Date.now() };
  let msg;
  if (p.k === 'msg') msg = { ...base, type: 'text', text: String(p.text) };
  else if (p.k === 'voice') msg = { ...base, type: 'voice', blob: C.b64ToBlob(p.data, p.mime), duration: p.duration };
  else if (p.k === 'file') {
    const blob = C.b64ToBlob(p.data, p.mime || 'application/octet-stream');
    msg = { ...base, type: 'file', name: String(p.name).slice(0, 200), size: blob.size, mime: blob.type, status: 'done', blob };
  } else if (p.k === 'react') return applyReaction(g.profile.username, it.from, p);
  else if (p.k === 'del') return applyDelete(g, it.from, p);
  else return;
  if (await S.store.addMessage(msg)) onNewIncoming(g, msg);
}

// Messaggi arrivati prima della chiave (es. busta non ancora aperta): li teniamo
// da parte, cifrati, e riproviamo quando arriva la chiave giusta.
async function addPending(it) {
  const list = (await S.store.get('gpending')) || [];
  if (list.some((x) => x.id === it.id && x.gid === it.gid)) return;
  list.push(it);
  await S.store.set('gpending', list.slice(-300));
}

async function retryPending(gid) {
  const list = (await S.store.get('gpending')) || [];
  const g = S.groups.get(gid);
  if (!g || !list.length) return;
  const ready = list.filter((it) => it.gid === gid && g.keys.has(C.groupEpochOf(it.data)));
  if (!ready.length) return;
  // quelle troppo vecchie (epoca non piu' disponibile) le lasciamo scadere
  await S.store.set('gpending', list.filter((it) => !ready.includes(it)));
  await holdNews(async () => {
    for (const it of ready.sort((a, b) => a.ts - b.ts)) await onGroupIncoming(it).catch((e) => console.warn(e));
  });
}

function updateGroupHeader(g, chat) {
  const el = chat.el;
  const n = g.view.members.length;
  $('.title', el).textContent = `${g.profile.displayName} - Gruppo`;
  $('.titlebar', el).dataset.status = 'online';
  $('.peer-name', el).textContent = `👪 ${g.profile.displayName} (${n} persone)`;
  $('.peer-psm', el).textContent = g.profile.psm;
  const av = $('.avatar', el);
  av.classList.add('group');
  paintAvatar(av, g.profile.username, g.profile.displayName);
  av.dataset.status = 'online';
  const ls = $('.link-state', el);
  const ready = g.keys.has(g.view.epoch);
  ls.textContent = (ready ? '🔒 gruppo cifrato' : '⏳ in attesa della chiave') + (ready && g.pq ? ' · 🛡️ PQ' : '');
  if (!S.online) ls.textContent = NO_SERVER;
  ls.className = 'link-state';
  ls.title = ready
    ? `Messaggi cifrati end-to-end con la chiave del gruppo (epoca ${g.view.epoch}), che il server non conosce.` + (g.pq ? ' Chiave ricevuta con cifratura ibrida post-quantistica (P-256 + ML-KEM-768).' : '')
    : 'La chiave del gruppo arriverà appena chi l\'ha creato sarà online';
  $('[data-act=file]', el).disabled = !ready;
  $('[data-act=file]', el).title = 'Invia file (fino a 2 MB nei gruppi)';
}

// Crea un gruppo (g = null) o cambia nome/membri di uno esistente.
function editGroup(g) {
  const friends = [...S.friends.values()].sort((a, b) => a.profile.displayName.localeCompare(b.profile.displayName));
  if (!g && !friends.length) return modal('Nuovo gruppo', (b) => b.append(h('p', { text: 'Per creare un gruppo devi prima avere degli amici: i gruppi si fanno con le persone della tua lista.' })));
  const current = new Set(g ? g.view.members.map((m) => m.username) : []);
  modal(g ? 'Modifica gruppo' : 'Nuovo gruppo', (body, close) => {
    const name = h('input', { class: 'link-box', maxlength: 64, placeholder: 'Nome del gruppo', value: g ? g.profile.displayName : '' });
    const checks = new Map();
    const list = h('div', { class: 'contacts', style: 'max-height:240px' });
    for (const f of friends) {
      const cb = h('input', { type: 'checkbox', value: f.profile.username });
      cb.checked = current.has(f.profile.username);
      checks.set(f.profile.username, cb);
      list.append(h('label', { class: 'contact' }, cb, h('span', { class: 'c-name', text: f.profile.displayName })));
    }
    // membri che non sono (piu') nostri amici: si possono solo togliere
    for (const m of g ? g.view.members : []) {
      if (m.username === me() || checks.has(m.username)) continue;
      const cb = h('input', { type: 'checkbox', value: m.username, checked: true, disabled: true });
      list.append(h('label', { class: 'contact offline', title: 'Non è più tra i tuoi amici: verrà tolto' }, cb, h('span', { class: 'c-name', text: m.displayName + ' (non amico)' })));
    }
    const err = h('p', { class: 'error' });
    body.append(
      h('p', { text: g ? 'Ogni modifica genera una chiave nuova: chi esce non potrà leggere i messaggi successivi.' : 'Scegli il nome e gli amici da aggiungere. Potranno scriversi tra loro anche se non sono amici fra di loro.' }),
      name,
      h('p', { class: 'hint', text: 'Il nome del gruppo è cifrato: il server vede solo chi ne fa parte.' }),
      list,
      err,
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'btn', type: 'button', text: 'Annulla', onclick: close }),
        h('button', {
          class: 'btn primary',
          type: 'button',
          text: g ? 'Salva' : 'Crea gruppo',
          onclick: async (e) => {
            const nm = name.value.trim();
            const members = [me(), ...[...checks].filter(([, cb]) => cb.checked).map(([u]) => u)];
            if (!nm) return (err.textContent = 'Dai un nome al gruppo');
            if (members.length < 2) return (err.textContent = 'Scegli almeno un amico');
            e.target.disabled = true;
            try {
              if (g) await rekeyGroup(g, { name: nm, members });
              else {
                const gid = C.b64.enc(C.randomBytes(18));
                await publishGroup('group-create', gid, 1, nm, members);
                const ng = S.groups.get(gid);
                if (ng) await systemMessage(ng, `Hai creato il gruppo “${nm}”.`);
                if (ng) openChat(ng);
              }
              close();
            } catch (ex) {
              err.textContent = ex.message;
              e.target.disabled = false;
            }
          },
        })
      )
    );
    setTimeout(() => name.focus(), 50);
  });
}

function showGroupInfo(g) {
  modal(g.profile.displayName, (body, close) => {
    const owner = g.view.owner === me();
    const signed = new Set(g.info ? g.info.members : []);
    const list = h('div', { class: 'member-list' });
    for (const m of g.view.members) {
      const friend = S.friends.has(m.username);
      list.append(
        h(
          'div',
          { class: 'member' },
          h('span', { text: (m.username === g.view.owner ? '👑 ' : '') + (m.username === me() ? `${m.displayName} (tu)` : m.displayName) }),
          h('span', { class: 'hint', text: `@${m.username}` + (m.username === me() ? '' : friend ? ' · amico' : ' · non nella tua lista') }),
          signed.has(m.username) ? null : h('span', { class: 'warn-text', text: ' ⚠️ senza chiave' })
        )
      );
    }
    const extra = g.view.members.filter((m) => !signed.has(m.username));
    body.append(
      h('p', { text: `${g.view.members.length} persone. Il gruppo è gestito da ${memberName(g, g.view.owner)}.` }),
      list,
      extra.length && g.info
        ? h('p', { class: 'warn-text', text: 'Alcune persone risultano nel gruppo sul server ma non hanno ricevuto la chiave da chi lo gestisce: non possono leggere i messaggi.' })
        : null,
      h('p', {
        class: 'hint',
        text: g.pq
          ? '🛡️ La chiave del gruppo (AES-256) ti è arrivata con cifratura ibrida post-quantistica P-256 + ML-KEM-768. Cambia a ogni modifica del gruppo.'
          : '🔒 La chiave del gruppo (AES-256) ti è arrivata cifrata end-to-end. La protezione post-quantistica si attiva quando tu e chi gestisce il gruppo avete entrambi la versione aggiornata.',
      }),
      h(
        'div',
        { class: 'actions' },
        h('button', {
          class: 'btn',
          text: 'Cancella cronologia',
          onclick: async () => {
            if (!(await confirmBox('Cancellare la cronologia di questo gruppo da questo dispositivo?'))) return;
            await S.store.clearHistory(g.profile.username);
            const c = S.chats.get(g.profile.username);
            if (c) loadHistory(c);
          },
        }),
        owner ? h('button', { class: 'btn', text: 'Modifica', onclick: () => editGroup(g) }) : null,
        h('button', {
          class: 'btn danger',
          text: owner ? 'Chiudi il gruppo' : 'Esci dal gruppo',
          onclick: async () => {
            if (!(await confirmBox(owner ? 'Chiudere il gruppo per tutti? I messaggi restano solo nelle cronologie di ciascuno.' : 'Uscire dal gruppo?'))) return;
            wsSend({ t: 'group-leave', gid: g.gid });
          },
        })
      )
    );
  });
}

// ======================================================================= reazioni
// Funzionano nelle chat a due e nei gruppi: viaggiano cifrate come i messaggi.
function showReactionPicker(chat, btn) {
  document.querySelectorAll('.react-picker').forEach((x) => x.remove());
  const picker = h(
    'div',
    { class: 'react-picker' },
    REACTIONS.map((em) =>
      h('button', {
        type: 'button',
        text: em,
        onclick: (e) => {
          e.stopPropagation();
          picker.remove();
          toggleReaction(chat, btn.dataset.id, em);
        },
      })
    )
  );
  btn.closest('.msg').append(picker);
  setTimeout(() => addEventListener('pointerdown', (e) => !picker.contains(e.target) && picker.remove(), { once: true }), 0);
}

async function toggleReaction(chat, id, emoji) {
  const msg = await S.store.getMessage(id);
  if (!msg || msg.deleted || msg.peer !== chat.f.profile.username) return;
  if (!S.online && (chat.f.isGroup || !isDirect(chat.f))) return toast('Senza server', 'Le reazioni si possono mettere solo quando il server risponde.');
  const on = !(msg.reactions?.[emoji] || []).includes(me());
  await setReaction(msg, me(), emoji, on);
  const p = { k: 'react', ref: id, emoji, on, ts: Date.now() };
  const f = chat.f;
  if (f.isGroup) {
    const key = f.keys.get(f.view.epoch);
    if (key) wsSend({ t: 'group-relay', gid: f.gid, id: C.randomId(), data: await C.sealGroup(key, f.gid, f.view.epoch, me(), { ...p, id: C.randomId() }) });
  } else sendPayload(f, p);
}

async function applyReaction(peer, from, p) {
  if (!REACTIONS.includes(p.emoji) || typeof p.ref !== 'string') return;
  const msg = await S.store.getMessage(p.ref);
  // solo messaggi della stessa conversazione: niente reazioni "trasversali"
  if (!msg || msg.deleted || msg.peer !== peer) return;
  await setReaction(msg, from, p.emoji, !!p.on);
}

async function setReaction(msg, user, emoji, on) {
  const r = (msg.reactions = msg.reactions || {});
  const list = new Set(r[emoji] || []);
  on ? list.add(user) : list.delete(user);
  r[emoji] = [...list];
  if (!r[emoji].length) delete r[emoji];
  if (await S.store.updateMessage(msg)) refreshMessage(msg);
}

// ======================================================================= cancellazione
// Chi ha scritto un messaggio o un file puo' eliminarlo per tutti; chi l'ha ricevuto solo
// dalla propria chat, su questo dispositivo. Il contenuto sparisce davvero dall'archivio:
// al suo posto resta un segnaposto con l'id, cosi' un doppione non lo fa ricomparire.
//   visibile:  { id, peer, ts, dir, from, fromName, type: 'deleted', deleted: true }
//   nascosto:  { id, deleted: true }  (senza "peer" non compare ne' in chat ne' in ricerca)
// La richiesta per gli altri e' un messaggio cifrato { k: 'del', id, ref }. Resta in kv
// "del:<id>" finche' il server non conferma di averla in coda: vale anche senza server.
const visibleTombstone = ({ id, peer, ts, dir, from, fromName }) => ({ id, peer, ts, dir, from, fromName, type: 'deleted', deleted: true });
// mai uscito da qui: nessuno da avvisare
const neverSent = (msg) => msg.status === 'waiting' && !msg.tried;

async function askDelete(chat, id) {
  const msg = await S.store.getMessage(id);
  if (!msg || msg.peer !== chat.f.profile.username) return;
  const mine = msg.dir === 'out' && !msg.deleted;
  const what = msg.type === 'file' ? 'questo file' : 'questo messaggio';
  // finche' il file e' in viaggio "solo per me" non avrebbe senso: lo spediamo noi
  const busy = msg.type === 'file' && !chat.f.isGroup && (msg.status === 'offered' || msg.status === 'sending');
  let text = `Vuoi eliminare ${what}? Sparisce solo dalla tua chat, su questo dispositivo.`;
  if (msg.deleted) text = 'Vuoi togliere questa riga dalla tua chat?';
  else if (mine && neverSent(msg)) text = `Vuoi eliminare ${what}? Non è ancora partito e non verrà spedito.`;
  else if (mine) text = `Vuoi eliminare ${what}? Chi ha già salvato un file o copiato un testo ne conserva la copia.`;
  modal(msg.type === 'file' ? 'Elimina file' : 'Elimina messaggio', (body, close) => {
    const button = (label, forAll) =>
      h('button', {
        class: 'btn danger',
        type: 'button',
        text: label,
        onclick: () => {
          close();
          deleteMessage(chat.f, id, forAll).catch((e) => toast('Elimina', e.message));
        },
      });
    const choices = !mine ? [button('Elimina', false)] : neverSent(msg) ? [button('Elimina', true)] : [!busy && button('Elimina solo per me', false), button('Elimina per tutti', true)];
    body.append(h('p', { text }), h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', text: 'Annulla', onclick: close }), choices));
  });
}

async function deleteMessage(f, id, forAll) {
  const peer = f.profile.username;
  let old = null;
  let req = null;
  const now = await S.store.replaceMessage(id, (cur) => {
    if (!cur || cur.peer !== peer) return null;
    old = cur;
    if (!forAll || cur.dir !== 'out' || cur.deleted || neverSent(cur)) return { msg: { id, deleted: true } };
    req = { id: C.randomId(), ref: id, peer };
    return { msg: { ...visibleTombstone(cur), unsent: true }, kv: ['del:' + req.id, req] };
  });
  if (!now) return;
  refreshMessage(now.peer ? now : { ...now, gone: peer });
  if (old.type === 'file' && !f.isGroup && !old.deleted) {
    if (old.dir === 'in' && old.status === 'offered') sendPayload(f, { k: 'file-reject', id }, { p2pOnly: true });
    dropTransfer(f, id);
  }
  if (req) await sendDelete(req);
}

// Ferma l'invio o la ricezione in corso di un file cancellato.
function dropTransfer(f, msgId) {
  const out = f.outgoing.get(msgId);
  if (out) {
    out.cancelled = out.settled = true;
    f.outgoing.delete(msgId);
  }
  for (const [transfer, t] of f.incoming) if (t.msgId === msgId) f.incoming.delete(transfer);
  S.progress.delete(msgId);
}

// In diretta a chi e' collegato e comunque nella coda del server, che la tiene per gli
// altri dispositivi. Ripeterla non fa danni.
async function sendDelete(req) {
  const isGroup = req.peer.startsWith('g:');
  const f = isGroup ? groupByPeer(req.peer) : S.friends.get(req.peer);
  if (!f) {
    if (S.initialSync) await S.store.del('del:' + req.id); // amicizia o gruppo che non c'e' piu'
    return;
  }
  const payload = { k: 'del', id: req.id, ref: req.ref };
  let sent;
  if (isGroup) {
    const epoch = f.view.epoch;
    const key = f.keys.get(epoch);
    if (!key) return;
    sent = wsSend({ t: 'group-relay', gid: f.gid, id: req.id, data: await C.sealGroup(key, f.gid, epoch, me(), payload) });
  } else {
    const data = await sealFor(f, payload, `${me()}>${req.peer}`);
    const links = openLinks(f);
    for (const l of links) sendWire(l, data);
    sent = wsSend({ t: 'relay', to: req.peer, id: req.id, data }) || links.length > 0;
  }
  if (!sent) return;
  const msg = await S.store.replaceMessage(req.ref, (cur) => {
    if (!cur || !cur.unsent) return null;
    const { unsent, ...rest } = cur;
    return { msg: rest };
  });
  if (msg) refreshMessage(msg);
}

async function flushDeletes() {
  for (const req of await S.store.list('del:')) await sendDelete(req);
}

async function applyDelete(f, from, p) {
  if (typeof p.ref !== 'string' || !p.ref || p.ref.length > 64) return;
  const peer = f.profile.username;
  const msg = await S.store.replaceMessage(p.ref, (cur) => {
    // arrivata prima del messaggio: ricordiamo di scartarlo
    if (!cur) return { msg: { id: p.ref, deleted: true, early: { peer, by: from } } };
    // solo l'autore, e solo nella stessa conversazione
    if (cur.deleted || cur.dir !== 'in' || cur.peer !== peer || (cur.from || cur.peer) !== from) return null;
    return { msg: visibleTombstone(cur) };
  });
  if (!msg || !msg.peer) return;
  if (!f.isGroup) dropTransfer(f, msg.id);
  if (f.note && f.note.id === msg.id && f.note.n) f.note.n.close();
  refreshMessage(msg);
}

// ======================================================================= ricerca
// Il server non ha i messaggi in chiaro: si cerca nello storico locale
// (IndexedDB) di questo dispositivo, tra testi, nomi dei file, vocali e link.
async function convName(peer) {
  if (peer.startsWith('g:')) {
    const g = groupByPeer(peer);
    if (g) return '👪 ' + g.profile.displayName;
    const names = (await S.store.get('convNames')) || {};
    return '👪 ' + (names[peer] || 'Gruppo');
  }
  return S.friends.get(peer)?.profile.displayName || peer;
}

function highlight(text, terms, width = 70) {
  // mappa tra il testo normalizzato (senza accenti) e quello originale
  let norm = '';
  const map = [];
  for (let i = 0; i < text.length; i++) {
    const n = normalize(text[i]);
    for (let j = 0; j < n.length; j++) map.push(i);
    norm += n;
  }
  const ranges = [];
  for (const t of terms) {
    let at = norm.indexOf(t);
    while (at >= 0 && t) {
      ranges.push([map[at], map[at + t.length - 1] + 1]);
      at = norm.indexOf(t, at + t.length);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const first = ranges.length ? ranges[0][0] : 0;
  const start = Math.max(0, first - width);
  const end = Math.min(text.length, first + width * 2);
  const frag = document.createDocumentFragment();
  if (start > 0) frag.append('…');
  let pos = start;
  for (const [a, b] of ranges) {
    if (b <= pos || a >= end) continue;
    if (a > pos) frag.append(text.slice(pos, a));
    frag.append(h('mark', { text: text.slice(Math.max(a, pos), Math.min(b, end)) }));
    pos = Math.min(b, end);
  }
  if (pos < end) frag.append(text.slice(pos, end));
  if (end < text.length) frag.append('…');
  return frag;
}

function openSearch({ q = '', peer = '' } = {}) {
  modal('Cerca nei messaggi', async (body, close) => {
    body.closest('.modal-window').classList.add('wide');
    const input = h('input', { class: 'link-box search-input', type: 'search', placeholder: 'Parole, nomi di file, link...', value: q, 'aria-label': 'Cerca' });
    const kind = h(
      'select',
      { 'aria-label': 'Tipo' },
      h('option', { value: 'all', text: 'Tutto' }),
      h('option', { value: 'text', text: 'Messaggi' }),
      h('option', { value: 'file', text: 'File e vocali' }),
      h('option', { value: 'link', text: 'Link' })
    );
    const where = h('select', { 'aria-label': 'Conversazione' }, h('option', { value: '', text: 'Tutte le conversazioni' }));
    for (const g of [...S.groups.values()].sort((a, b) => a.profile.displayName.localeCompare(b.profile.displayName)))
      where.append(h('option', { value: g.profile.username, text: '👪 ' + g.profile.displayName }));
    for (const f of [...S.friends.values()].sort((a, b) => a.profile.displayName.localeCompare(b.profile.displayName)))
      where.append(h('option', { value: f.profile.username, text: f.profile.displayName }));
    where.value = peer;
    const results = h('div', { class: 'search-results' });
    const count = h('p', { class: 'hint' });
    body.append(input, h('div', { class: 'search-filters' }, kind, where), count, results);
    let seq = 0;
    const run = async () => {
      const my = ++seq;
      const text = input.value.trim();
      if (!text && kind.value === 'all') {
        results.textContent = '';
        count.textContent = '🔒 La ricerca avviene solo su questo dispositivo: il server non ha i tuoi messaggi.';
        return;
      }
      const found = await S.store.search(text, { kind: kind.value, peer: where.value || null });
      if (my !== seq) return;
      const terms = normalize(text).split(/\s+/).filter(Boolean);
      results.textContent = '';
      count.textContent = found.length ? (found.length >= 200 ? 'Più di 200 risultati, ecco i più recenti:' : found.length === 1 ? '1 risultato' : `${found.length} risultati`) : 'Nessun risultato su questo dispositivo.';
      const names = new Map();
      for (const m of found) {
        if (!names.has(m.peer)) names.set(m.peer, await convName(m.peer));
        if (my !== seq) return;
        const conv = names.get(m.peer);
        const g = m.peer.startsWith('g:') ? groupByPeer(m.peer) : null;
        const who = m.dir === 'out' ? 'Tu' : m.dir === 'sys' ? '' : g ? memberName(g, m.from, m.fromName) : m.fromName || conv;
        const icon = m.type === 'file' ? '📎 ' : m.type === 'voice' ? '🎤 ' : m.type === 'meet' ? '👥 ' : '';
        const txt = m.type === 'file' ? `${m.name} (${fmtSize(m.size || 0)})` : m.type === 'voice' ? 'Messaggio vocale' : m.type === 'meet' ? 'Invito a una riunione' : m.text || '';
        const date = new Date(m.ts).toLocaleString('it-IT', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        results.append(
          h(
            'button',
            {
              type: 'button',
              class: 'search-hit',
              onclick: () => {
                close();
                jumpTo(m.peer, m.id);
              },
            },
            h('div', { class: 'hit-head' }, h('b', { text: conv }), who && who !== conv ? h('span', { text: ' · ' + who }) : null, h('span', { class: 'hit-date', text: date })),
            h('div', { class: 'hit-text' }, icon, highlight(txt, terms))
          )
        );
      }
    };
    let timer;
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(run, 150);
    });
    kind.addEventListener('change', run);
    where.addEventListener('change', run);
    input.addEventListener('keydown', (e) => e.key === 'Enter' && results.querySelector('.search-hit')?.click());
    setTimeout(() => input.focus(), 50);
    run();
  }).then(() => $('#modal .modal-window').classList.remove('wide'));
}

async function jumpTo(peer, id) {
  const conv = peer.startsWith('g:') ? groupByPeer(peer) : S.friends.get(peer);
  if (!conv) return toast('Ricerca', 'Questa conversazione non è più nella tua lista');
  const chat = openChat(conv);
  await chat.loaded;
  let el = $(`.messages [data-id="${CSS.escape(id)}"]`, chat.el);
  if (!el) {
    // messaggio piu' vecchio degli ultimi 200: carichiamo tutta la cronologia
    chat.full = true;
    await (chat.loaded = loadHistory(chat));
    el = $(`.messages [data-id="${CSS.escape(id)}"]`, chat.el);
  }
  if (!el) return;
  el.scrollIntoView({ block: 'center' });
  el.classList.remove('hit');
  void el.offsetWidth;
  el.classList.add('hit');
}

// ======================================================================= riunioni
const validMeetUrl = (u) => typeof u === 'string' && new RegExp('^' + (location.origin + BASE).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + 'meet\\.html#[A-Za-z0-9_-]{16,32}\\.[A-Za-z0-9_-]{16,64}$').test(u);

// La riunione e' ospitata da questo browser: si apre in una nuova scheda che
// fa da "centrale" per audio, video e chat. Gli amici scelti ricevono il link
// cifrato in chat; il link si puo' mandare anche a chi non usa Trillo.
function createMeeting(preselect) {
  const friends = [...S.friends.values()].sort((a, b) => (b.profile.online - a.profile.online) || a.profile.displayName.localeCompare(b.profile.displayName));
  modal('Nuova riunione', (body, close) => {
    const checks = new Map();
    body.append(
      h('p', { text: 'La riunione sarà ospitata dal tuo browser: tienine aperta la scheda finché dura. Fino a 8 persone, con webcam, chat e condivisione dello schermo.' }),
      friends.length ? h('p', { text: 'Invita subito degli amici (riceveranno il link in chat):' }) : h('p', { class: 'hint', text: 'Dopo potrai mandare il link a chi vuoi.' })
    );
    const list = h('div', { class: 'contacts', style: 'max-height:220px' });
    for (const f of friends) {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = f === preselect;
      checks.set(f, cb);
      list.append(h('label', { class: 'contact' + (f.profile.online ? '' : ' offline') }, cb, h('span', { class: 'c-name', text: f.profile.displayName + (f.profile.online ? '' : ' (offline)') })));
    }
    if (friends.length) body.append(list);
    body.append(
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'btn', type: 'button', text: 'Annulla', onclick: close }),
        h('button', {
          class: 'btn primary',
          type: 'button',
          text: 'Crea riunione',
          onclick: () => {
            const room = C.b64.enc(C.randomBytes(16));
            const secret = C.b64.enc(C.randomBytes(18));
            const url = `${location.origin}${BASE}meet.html#${room}.${secret}`;
            localStorage.setItem('trillo.host.' + room, '1');
            window.open(url, '_blank');
            const invited = [...checks].filter(([, cb]) => cb.checked).map(([f]) => f);
            for (const f of invited) sendMeetInvite(f, url);
            close();
            modal('Riunione creata', (b) => {
              const input = h('input', { class: 'link-box', readonly: true, value: url });
              b.append(
                h('p', { text: invited.length ? `Invito mandato a ${invited.map((f) => f.profile.displayName).join(', ')}.` : 'La riunione è aperta in una nuova scheda.' }),
                h('p', { text: 'Puoi mandare questo link anche ad altre persone, pure senza account Trillo. Sarai tu a farle entrare dalla sala d\'attesa.' }),
                input,
                h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'button', text: 'Copia link', onclick: (e) => navigator.clipboard.writeText(url).then(() => (e.target.textContent = 'Copiato ✓')).catch(() => input.select()) }))
              );
            });
          },
        })
      )
    );
  });
}

async function sendMeetInvite(f, url) {
  const msg = { id: C.randomId(), peer: f.profile.username, dir: 'out', ts: Date.now(), type: 'meet', url, status: 'sending' };
  await S.store.addMessage(msg);
  const c = S.chats.get(f.profile.username);
  if (c) appendMessage(c, msg);
  const via = await sendPayload(f, { k: 'meet-invite', id: msg.id, ts: msg.ts, url });
  if (via === 'p2p') setStatus(msg, 'sent');
  else if (!via) setStatus(msg, 'failed');
}

// ======================================================================= info amico
function showFriendInfo(f) {
  modal(`${f.profile.displayName}`, async (body, close) => {
    const num = await C.safetyNumber(S.me.publicKey, f.profile.publicKey);
    const pins = (await S.store.get('pins')) || {};
    const pin = pins[f.profile.username];
    const direct = isDirect(f);
    body.append(
      h('p', {}, h('b', { text: f.profile.displayName }), ` (@${f.profile.username})`),
      h('p', { text: 'Numero di sicurezza della vostra conversazione:' }),
      h('div', { class: 'safety', text: num }),
      h('p', { class: 'hint', text: 'Confrontatelo di persona o al telefono: se è uguale su entrambi i dispositivi, nessuno si è messo in mezzo.' }),
      pin && pin.verified ? h('p', { class: 'ok-text', text: '✓ Chiave verificata tramite il link d\'invito' }) : null,
      h('p', { text: direct ? '🔒 Connessione diretta P2P attiva' : '🔒 Connessione diretta non attiva: i messaggi passano cifrati dal server' }),
      h('p', {
        text: f.key2
          ? '🛡️ Cifratura post-quantistica attiva: messaggi, file, vocali e segnali delle chiamate usano una chiave ibrida P-256 + ML-KEM-768.'
          : '⚠️ Cifratura post-quantistica non ancora attiva con questo amico (si attiva da sola quando entrambi usate la versione aggiornata).',
      }),
      h(
        'div',
        { class: 'actions' },
        h('button', {
          class: 'btn',
          text: 'Cancella cronologia',
          onclick: async () => {
            if (!(await confirmBox(`Cancellare la cronologia con ${f.profile.displayName} da questo dispositivo?`))) return;
            await S.store.clearHistory(f.profile.username);
            const c = S.chats.get(f.profile.username);
            if (c) loadHistory(c);
            close();
          },
        }),
        h('button', {
          class: 'btn danger',
          text: 'Rimuovi amico',
          onclick: async () => {
            if (!(await confirmBox(`Rimuovere ${f.profile.displayName} dagli amici? Per tornare amici servirà un nuovo invito.`))) return;
            wsSend({ t: 'friend-remove', username: f.profile.username });
            close();
          },
        })
      )
    );
  });
}

// ======================================================================= modali, toast, notifiche
function modal(title, build, { closable = true } = {}) {
  const m = $('#modal');
  $('.modal-title', m).textContent = title;
  const body = $('.modal-body', m);
  body.textContent = '';
  const btn = $('.modal-close', m);
  btn.hidden = !closable;
  let done;
  const p = new Promise((r) => (done = r));
  const close = () => {
    m.hidden = true;
    done();
  };
  btn.onclick = close;
  m.onclick = (e) => {
    if (closable && e.target === m) close();
  };
  m.hidden = false;
  build(body, close);
  return p;
}

function confirmBox(text) {
  return new Promise((resolve) => {
    let answer = false;
    modal('Conferma', (body, close) => {
      body.append(
        h('p', { text }),
        h(
          'div',
          { class: 'actions' },
          h('button', { class: 'btn', text: 'Annulla', onclick: close }),
          h('button', {
            class: 'btn danger',
            text: 'Conferma',
            onclick: () => {
              answer = true;
              close();
            },
          })
        )
      );
    }).then(() => resolve(answer));
  });
}

function toast(title, text, onclick) {
  const t = h('div', { class: 'toast' }, h('b', { text: title }), String(text).slice(0, 120));
  t.addEventListener('click', () => {
    t.remove();
    onclick && onclick();
  });
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 6000);
}

function notify(title, body, f) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (S.pushOn) return; // ci pensa la notifica push del server (stesso avviso, niente doppioni)
  try {
    const n = new Notification(title, { body: String(body).slice(0, 120), icon: BASE + 'icon-192.png', tag: 'trillo-' + f.profile.username });
    n.onclick = () => {
      window.focus();
      openChat(f);
      n.close();
    };
    return n;
  } catch {}
}

// ======================================================================= app installata e background
// Su telefono il browser congela le pagine in background: il WebSocket cade e il P2P si ferma.
// Strategia: quando l'app resta nascosta per un po' chiudiamo il P2P e lo diciamo al server,
// cosi' gli amici mandano tutto via server (cifrato) e il server ci avvisa con una notifica push.
// Al ritorno in primo piano ci ricolleghiamo subito.
const MOBILE = matchMedia('(pointer: coarse)').matches || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const BG_DELAY = 15000;
let bgTimer = null;

function setupLifecycle() {
  document.addEventListener('visibilitychange', onVisibility);
  addEventListener('online', wakeConnection);
  addEventListener('pageshow', (e) => e.persisted && wakeConnection());
  document.addEventListener('resume', wakeConnection); // Page Lifecycle (Chrome Android)
}

function onVisibility() {
  clearTimeout(bgTimer);
  if (document.hidden) {
    reportVisibility();
    if (MOBILE) bgTimer = setTimeout(goBackground, BG_DELAY);
  } else {
    if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
    leaveBackground();
    wakeConnection();
  }
}

function reportVisibility() {
  wsSend({ t: 'visibility', hidden: document.hidden, bg: S.bg });
}

function goBackground() {
  if (!document.hidden || S.stopped || !S.session) return;
  // chiamata o file in corso: non tagliamo il P2P, riproviamo piu' tardi
  const busy = S.call || [...S.friends.values()].some((f) => f.incoming.size || [...f.outgoing.values()].some((o) => !o.settled));
  if (busy) return (bgTimer = setTimeout(goBackground, BG_DELAY));
  S.bg = true;
  reportVisibility();
  for (const f of S.friends.values()) closeLinks(f);
}

function leaveBackground() {
  const was = S.bg;
  S.bg = false;
  reportVisibility();
  if (was && !S.stopped) for (const f of S.friends.values()) if (f.profile.online && !f.profile.bg) sayHello(f);
}

// Al ritorno: se il socket e' caduto ci ricolleghiamo subito; se sembra aperto lo verifichiamo
// con un ping (dopo una pausa lunga puo' essere morto senza saperlo).
function wakeConnection() {
  if (S.stopped || !S.session) return;
  const ws = S.ws;
  if (!ws || ws.readyState >= 2) {
    clearTimeout(S.reconnTimer);
    S.wsBackoff = 1000;
    return connect();
  }
  if (ws.readyState !== 1) return;
  wsSend({ t: 'ping' });
  clearTimeout(S.pingTimer);
  S.pingTimer = setTimeout(() => {
    if (S.ws !== ws || S.stopped) return;
    S.ws = null;
    try {
      ws.close();
    } catch {}
    setConn(false);
    S.wsBackoff = 1000;
    connect();
  }, 4000);
}

function handlePendingHash() {
  const p = S.pendingHash;
  if (!p || S.stopped) return;
  // la chat si apre anche dalla copia locale; per il resto aspettiamo il server
  const f = p.chat && (p.chat.startsWith('g:') ? S.groups.get(p.chat.slice(2)) : S.friends.get(p.chat));
  if (!f && !S.initialSync) return;
  S.pendingHash = null;
  if (p.meet) return $('#btn-meet').click();
  if (f) openChat(f);
}

// ---------------------------------------------------------------- notifiche push
function b64urlToBytes(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const sameBytes = (a, b) => a && b && a.byteLength === b.byteLength && new Uint8Array(a).every((x, i) => x === b[i]);

async function pushRegistration() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  return (await navigator.serviceWorker.getRegistration(BASE)) || null;
}

async function setupPush() {
  if (!('Notification' in window) || Notification.permission !== 'granted' || S.stopped) return;
  try {
    if (!(await pushRegistration())) return;
    const reg = await navigator.serviceWorker.ready;
    const { key } = await fetch(BASE + 'api/push-key').then((r) => r.json());
    const appKey = b64urlToBytes(key);
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options && sub.options.applicationServerKey && !sameBytes(sub.options.applicationServerKey, appKey)) {
      await sub.unsubscribe(); // il server ha cambiato chiavi
      sub = null;
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
    S.pushOn = wsSend({ t: 'push-subscribe', sub: sub.toJSON() });
  } catch (e) {
    console.warn('Notifiche push non disponibili:', e.message);
  }
}

async function stopPush() {
  try {
    const reg = await pushRegistration();
    const sub = reg && (await reg.pushManager.getSubscription());
    if (sub) {
      wsSend({ t: 'push-unsubscribe', endpoint: sub.endpoint });
      await sub.unsubscribe();
    }
  } catch {}
  S.pushOn = false;
}

// ---------------------------------------------------------------- installazione
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function setupInstall() {
  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    S.installPrompt = e;
    let btn = $('#btn-install');
    if (!btn) {
      btn = h('button', { id: 'btn-install', class: 'btn icon', type: 'button', title: 'Installa Trillo come app', text: '📲', onclick: installApp });
      $('#btn-notify').before(btn);
    }
    btn.hidden = false;
  });
  addEventListener('appinstalled', () => {
    S.installPrompt = null;
    const btn = $('#btn-install');
    if (btn) btn.hidden = true;
  });
}

async function installApp() {
  const p = S.installPrompt;
  if (!p) return;
  S.installPrompt = null;
  p.prompt();
  await p.userChoice.catch(() => {});
  const btn = $('#btn-install');
  if (btn) btn.hidden = true;
}

function appInfoBox() {
  const box = h('div', { class: 'hint' });
  if (isStandalone()) box.append(h('p', { text: '✅ Trillo è installato come app su questo dispositivo.' }));
  else if (S.installPrompt) box.append(h('p', {}, h('button', { class: 'btn', text: '📲 Installa Trillo come app', onclick: installApp })));
  else if (isIOS) box.append(h('p', { text: '📲 Per installarlo: in Safari tocca Condividi → “Aggiungi alla schermata Home”. Su iPhone le notifiche funzionano solo dall\'app installata.' }));
  else box.append(h('p', { text: '📲 Per installarlo: dal menu del browser scegli “Installa app” o “Aggiungi a schermata Home”.' }));

  if (!('Notification' in window) || !('PushManager' in window)) {
    box.append(h('p', { text: isIOS && !isStandalone() ? '🔕 Notifiche: disponibili dopo aver installato l\'app.' : '🔕 Questo browser non supporta le notifiche push.' }));
  } else if (S.pushOn) {
    box.append(h('p', { text: '🔔 Notifiche attive: messaggi, trilli e chiamate ti avvisano anche con l\'app chiusa.' }));
  } else if (Notification.permission === 'denied') {
    box.append(h('p', { text: '🔕 Notifiche bloccate: riattivale dalle impostazioni del sito nel browser.' }));
  } else {
    box.append(
      h('p', {}, h('button', {
        class: 'btn',
        text: '🔔 Attiva le notifiche',
        onclick: async (e) => {
          if ((await Notification.requestPermission()) === 'granted') {
            $('#btn-notify').hidden = true;
            await setupPush();
            e.target.replaceWith(h('span', { text: S.pushOn ? '🔔 Notifiche attive.' : 'Notifiche permesse.' }));
          }
        },
      }))
    );
  }
  return box;
}
