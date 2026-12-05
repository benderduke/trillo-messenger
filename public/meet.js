// Trillo Messenger - riunioni multi-utente.
// Topologia a stella: il browser di chi crea la riunione (l'host) e' il centro.
// Ogni partecipante ha una connessione WebRTC diretta con l'host, che inoltra
// audio, video e chat agli altri. Il server inoltra solo segnali cifrati.
import * as C from './crypto.js';
import { LocalStore } from './db.js';
import { PeerLink } from './peer.js';
import { sounds } from './sounds.js';
import { keepAwake } from './wakelock.js';

const BASE = new URL('./', location.href).pathname;

const $ = (s, el = document) => el.querySelector(s);
const h = (tag, props = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
};

const MAX_PARTICIPANTS = 8; // host compreso: oltre, la banda in upload dell'host non basta
const VIDEO = { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { max: 24 } };

const M = {
  room: null,
  key: null,
  isHost: false,
  ws: null,
  user: null, // utente Trillo verificato dal server (se ha fatto l'accesso)
  token: null,
  name: '',
  local: null, // MediaStream locale (camera/microfono)
  camTrack: null,
  screenTrack: null,
  mic: true,
  cam: true,
  pid: null, // id assegnato dal server (ospite)
  link: null, // ospite: collegamento con l'host
  guests: new Map(), // host: pid -> ospite
  knocks: new Map(), // host: sala d'attesa
  roster: [],
  tiles: new Map(), // streamId -> tile
  remoteStreams: new Map(), // ospite: streamId -> MediaStream ricevuto
  joined: false,
  ended: false,
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

boot();

async function boot() {
  const m = location.hash.match(/^#([A-Za-z0-9_-]{16,32})\.([A-Za-z0-9_-]{16,64})$/);
  if (!m) return notice('Link della riunione non valido.', { home: true });
  M.room = m[1];
  M.key = await C.deriveRoomKey(m[2]);
  M.isHost = localStorage.getItem('trillo.host.' + M.room) === '1';
  fetch(BASE + 'api/config')
    .then((r) => r.json())
    .then((c) => c.iceServers && (M.iceServers = c.iceServers))
    .catch(() => {});

  // Se l'utente ha fatto l'accesso a Trillo in questo browser, il server puo'
  // confermare agli altri chi e' (altrimenti entra come ospite).
  const last = localStorage.getItem('trillo.lastUser');
  if (last) {
    try {
      const store = await LocalStore.open(last);
      const s = await store.get('session');
      if (s) {
        M.token = s.token;
        M.name = localStorage.getItem('trillo.displayName.' + last) || last;
      }
    } catch {}
  }
  if (M.isHost && !M.token) return notice('Per ospitare la riunione devi aver fatto l\'accesso a Trillo in questo browser.', { home: true });
  prejoin();
}

// ======================================================================= ingresso
async function prejoin() {
  $('#prejoin').hidden = false;
  $('#prejoin-title').textContent = M.isHost ? 'Avvia la tua riunione' : 'Partecipa alla riunione';
  $('#join-btn').textContent = M.isHost ? 'Avvia riunione' : 'Chiedi di entrare';
  const nameInput = $('#join-name');
  nameInput.value = M.name || localStorage.getItem('trillo.guestName') || '';
  try {
    M.local = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: VIDEO });
  } catch {
    try {
      M.local = await navigator.mediaDevices.getUserMedia({ audio: true });
      $('#prejoin-error').textContent = 'Webcam non disponibile: entrerai solo con l\'audio.';
    } catch {
      M.local = new MediaStream();
      $('#prejoin-error').textContent = 'Microfono e webcam non disponibili: potrai solo guardare, ascoltare e scrivere.';
    }
  }
  M.camTrack = M.local.getVideoTracks()[0] || null;
  $('#preview').srcObject = M.local;
  const paint = () => {
    const mt = M.local.getAudioTracks()[0];
    $('#pre-mic').textContent = mt ? (M.mic ? '🎙️ Microfono attivo' : '🔇 Microfono spento') : '🔇 Nessun microfono';
    $('#pre-mic').classList.toggle('off', !M.mic || !mt);
    $('#pre-cam').textContent = M.camTrack ? (M.cam ? '🎥 Webcam attiva' : '🚫 Webcam spenta') : '🚫 Nessuna webcam';
    $('#pre-cam').classList.toggle('off', !M.cam || !M.camTrack);
    $('#preview-off').hidden = !!(M.camTrack && M.cam);
    applyTrackState();
  };
  $('#pre-mic').onclick = () => ((M.mic = !M.mic), paint());
  $('#pre-cam').onclick = () => ((M.cam = !M.cam), paint());
  paint();
  nameInput.addEventListener('keydown', (e) => e.key === 'Enter' && $('#join-btn').click());
  $('#join-btn').onclick = () => {
    const name = nameInput.value.trim();
    if (!name) return ($('#prejoin-error').textContent = 'Scrivi il tuo nome.');
    M.name = name.slice(0, 40);
    if (!M.token) localStorage.setItem('trillo.guestName', M.name);
    $('#prejoin').hidden = true;
    notice(M.isHost ? 'Apertura della riunione...' : 'Collegamento...');
    connect();
  };
}

function applyTrackState() {
  if (!M.local) return;
  for (const t of M.local.getAudioTracks()) t.enabled = M.mic;
  if (M.camTrack) M.camTrack.enabled = M.cam;
}

function notice(text, { home = false, spin = !home } = {}) {
  $('#notice').hidden = false;
  $('#notice-text').textContent = text;
  $('#notice-spin').hidden = !spin;
  $('#notice-home').hidden = !home;
}

// ======================================================================= server
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const q = 'meet=1' + (M.token ? '&token=' + encodeURIComponent(M.token) : '');
  const ws = (M.ws = new WebSocket(`${proto}://${location.host}${BASE}ws?${q}`));
  let queue = Promise.resolve();
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    queue = queue.then(() => onServer(msg)).catch((err) => console.error(err));
  };
  ws.onclose = () => {
    if (M.ended) return;
    if (M.isHost) end('La connessione al server si è interrotta: la riunione è terminata.');
    else if (!M.joined) end('Impossibile raggiungere il server.');
    // un ospite gia' dentro resta collegato in P2P con l'host anche senza server
  };
}

function wsSend(obj) {
  if (M.ws && M.ws.readyState === 1) M.ws.send(JSON.stringify(obj));
}

async function onServer(m) {
  switch (m.t) {
    case 'meet-hello':
      M.user = m.user;
      if (M.isHost) wsSend({ t: 'meet-open', room: M.room });
      else wsSend({ t: 'meet-knock', room: M.room, data: await C.seal(M.key, { name: M.name }, 'knock:' + M.room) });
      break;
    case 'meet-opened':
      enterRoom();
      break;
    case 'meet-error':
      end(m.error);
      break;
    case 'meet-waiting':
      M.pid = m.pid;
      notice('Sei in sala d\'attesa: l\'host ti farà entrare a breve...');
      break;
    case 'meet-admitted':
      guestStart();
      break;
    case 'meet-ended':
      end(
        {
          host: 'La riunione è terminata: l\'host è uscito.',
          denied: 'L\'host non ti ha fatto entrare.',
          kicked: 'Sei stato rimosso dalla riunione.',
          replaced: 'Hai aperto questa riunione in un\'altra scheda.',
          full: 'La riunione è piena.',
        }[m.reason] || 'La riunione è terminata.'
      );
      break;
    case 'meet-knock':
      if (M.isHost) await hostKnock(m);
      break;
    case 'meet-left':
      if (M.isHost) hostRemoveGuest(m.pid, 'left');
      break;
    case 'meet-signal':
      if (M.isHost) {
        const g = M.guests.get(m.pid);
        if (!g) return;
        try {
          g.link.handleSignal(await C.open(M.key, m.data, `meet:${M.room}:${m.pid}>h`));
        } catch {
          console.warn('segnale non autentico');
        }
      } else if (M.link) {
        try {
          M.link.handleSignal(await C.open(M.key, m.data, `meet:${M.room}:h>${M.pid}`));
        } catch {
          console.warn('segnale non autentico');
        }
      }
      break;
  }
}

function end(text) {
  keepAwake(false);
  if (M.ended) return;
  M.ended = true;
  try {
    M.ws && M.ws.close();
  } catch {}
  if (M.link) M.link.close();
  for (const g of M.guests.values()) g.link.close();
  if (M.local) M.local.getTracks().forEach((t) => t.stop());
  if (M.screenTrack) M.screenTrack.stop();
  if (M.joined) sounds.play('hangup');
  $('#room').hidden = true;
  $('#prejoin').hidden = true;
  notice(text, { home: true });
}

// ======================================================================= stanza (comune)
function enterRoom() {
  M.joined = true;
  keepAwake(true); // schermo acceso finche' si e' in riunione
  $('#notice').hidden = true;
  $('#room').hidden = false;
  document.title = (M.isHost ? 'La tua riunione' : 'Riunione') + ' - Trillo';
  $('#room-title').textContent = M.isHost ? 'La tua riunione (ospitata da questo browser)' : 'Riunione Trillo';
  addTile('local', M.local, M.name + ' (tu)', true);
  setupControls();
  renderSide();
  if (M.isHost) {
    $('#lobby').hidden = false;
    $('#auto-admit').onchange = (e) => {
      if (e.target.checked) for (const k of [...M.knocks.values()]) hostAdmit(k.pid);
    };
    addEventListener('beforeunload', (e) => {
      if (M.guests.size && !M.ended) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
    systemLine('Riunione avviata. Usa “Invita” per copiare il link da mandare agli altri.');
    hostBroadcastRoster();
  }
}

function setupControls() {
  const mic = $('#c-mic');
  const cam = $('#c-cam');
  const paint = () => {
    mic.classList.toggle('off', !M.mic);
    mic.firstChild.textContent = M.mic ? '🎙️' : '🔇';
    cam.classList.toggle('off', !M.cam || !M.camTrack);
    cam.firstChild.textContent = M.cam && M.camTrack ? '🎥' : '🚫';
    $('#c-screen').classList.toggle('on', !!M.screenTrack);
    const t = M.tiles.get('local');
    if (t) t.el.classList.toggle('novideo', !(M.screenTrack || (M.cam && M.camTrack)));
  };
  M.paintControls = paint;
  mic.onclick = () => {
    M.mic = !M.mic;
    applyTrackState();
    paint();
    sendMyState();
  };
  cam.onclick = () => {
    if (!M.camTrack) return toast('Nessuna webcam disponibile');
    M.cam = !M.cam;
    applyTrackState();
    paint();
    sendMyState();
  };
  $('#c-screen').onclick = toggleScreen;
  $('#c-link').onclick = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      toast('Link copiato: mandalo a chi vuoi far entrare');
    } catch {
      prompt('Copia il link della riunione:', location.href);
    }
  };
  $('#c-side').onclick = () => $('#room').classList.toggle('side-open');
  $('#c-leave').onclick = () => {
    if (M.isHost && M.guests.size && !confirm('Uscendo termini la riunione per tutti. Continuare?')) return;
    wsSend({ t: 'meet-leave' });
    if (M.link) M.link.send(JSON.stringify({ t: 'bye' }));
    end(M.isHost ? 'Hai terminato la riunione.' : 'Sei uscito dalla riunione.');
  };
  document.querySelectorAll('.side-tabs .tab').forEach((t) =>
    t.addEventListener('click', () => {
      document.querySelectorAll('.side-tabs .tab').forEach((x) => x.classList.toggle('active', x === t));
      document.querySelectorAll('.side-panel').forEach((p) => (p.hidden = p.dataset.panel !== t.dataset.tab));
    })
  );
  const ta = $('#meet-composer textarea');
  $('#meet-composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = ta.value.trim();
    ta.value = '';
    if (text) sendChat(text);
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $('#meet-composer').requestSubmit();
    }
  });
  paint();
}

async function toggleScreen() {
  if (M.screenTrack) return stopScreen();
  if (!M.camTrack) return toast('Per condividere lo schermo entra con la webcam (anche spenta).');
  let s;
  try {
    s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { max: 15 } }, audio: false });
  } catch {
    return;
  }
  M.screenTrack = s.getVideoTracks()[0];
  M.screenTrack.onended = stopScreen;
  await replaceMyVideo(M.screenTrack);
  const t = M.tiles.get('local');
  t.video.srcObject = new MediaStream([M.screenTrack, ...M.local.getAudioTracks()]);
  t.el.classList.add('screen');
  M.paintControls();
  sendMyState();
}

async function stopScreen() {
  if (!M.screenTrack) return;
  M.screenTrack.onended = null;
  M.screenTrack.stop();
  M.screenTrack = null;
  await replaceMyVideo(M.camTrack);
  const t = M.tiles.get('local');
  t.video.srcObject = M.local;
  t.el.classList.remove('screen');
  M.paintControls();
  sendMyState();
}

async function replaceMyVideo(track) {
  if (M.isHost) for (const g of M.guests.values()) await g.link.replaceVideo(track);
  else if (M.link) await M.link.replaceVideo(track);
}

function myState() {
  return { mic: M.mic, cam: !!(M.screenTrack || (M.cam && M.camTrack)), screen: !!M.screenTrack };
}
function sendMyState() {
  if (M.isHost) {
    Object.assign(M.hostEntry || {}, myState());
    hostBroadcastRoster();
  } else if (M.link) M.link.send(JSON.stringify({ t: 'state', ...myState() }));
}

// ----------------------------------------------------------------- riquadri video
function addTile(id, stream, label, local = false) {
  let t = M.tiles.get(id);
  if (!t) {
    const video = h('video', { autoplay: true, playsinline: true });
    video.muted = local;
    const av = h('div', { class: 'avatar' });
    const el = h('div', { class: 'tile' + (local ? ' local' : '') }, video, h('div', { class: 'avatar-big' }, av), h('div', { class: 'label' }));
    t = { el, video, av };
    M.tiles.set(id, t);
    $('#grid').append(el);
    layoutGrid();
  }
  if (stream && t.video.srcObject !== stream) {
    t.video.srcObject = stream;
    t.video.play().catch(() => {});
  }
  setTileLabel(t, label);
  return t;
}

function setTileLabel(t, label, state) {
  $('.label', t.el).textContent = label + (state && !state.mic ? ' 🔇' : '') + (state && state.screen ? ' 🖥️' : '');
  paintAvatar(t.av, label);
  if (state) t.el.classList.toggle('novideo', !state.cam);
}

function removeTile(id) {
  const t = M.tiles.get(id);
  if (!t) return;
  t.el.remove();
  M.tiles.delete(id);
  layoutGrid();
}

function layoutGrid() {
  const n = M.tiles.size;
  const wide = innerWidth > 820;
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  $('#grid').style.setProperty('--cols', wide ? cols : Math.min(cols, 2));
}
addEventListener('resize', layoutGrid);

function paintAvatar(el, name) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = hash % 360;
  el.style.background = `linear-gradient(135deg, hsl(${hue} 70% 62%), hsl(${(hue + 40) % 360} 65% 45%))`;
  el.textContent = name.trim().charAt(0).toUpperCase();
}

// ----------------------------------------------------------------- chat e pannello
function sendChat(text) {
  if (M.isHost) hostChat('host', text);
  else if (M.link && M.link.isOpen) M.link.send(JSON.stringify({ t: 'chat', text }));
  else toast('Non sei collegato all\'host');
}

function showChat(c) {
  const box = $('#meet-messages');
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const mine = c.pid === (M.isHost ? 'host' : M.pid);
  box.append(
    h(
      'div',
      { class: 'msg ' + (mine ? 'out' : 'in') },
      h('div', { class: 'who' }, mine ? 'Tu:' : `${c.name} dice:`, h('span', { class: 'time', text: new Date(c.ts).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' }) })),
      h('div', { class: 'body', text: c.text })
    )
  );
  if (near || mine) box.scrollTop = box.scrollHeight;
  if (!mine) {
    sounds.play('message');
    if ($('[data-panel=chat]').hidden || !$('#room').classList.contains('side-open')) {
      if (innerWidth <= 820 || $('[data-panel=chat]').hidden) toast(`${c.name}: ${c.text}`);
    }
  }
}

function systemLine(text) {
  const box = $('#meet-messages');
  box.append(h('div', { class: 'msg system', text }));
  box.scrollTop = box.scrollHeight;
}

function renderSide() {
  const list = $('#people-list');
  list.textContent = '';
  for (const p of M.roster) {
    const mine = p.pid === (M.isHost ? 'host' : M.pid);
    const av = h('div', { class: 'avatar small' });
    paintAvatar(av, p.name);
    list.append(
      h(
        'div',
        { class: 'person' },
        av,
        h('div', { class: 'p-name' }, (p.name || '?') + (mine ? ' (tu)' : ''), h('div', { class: 'p-sub', text: (p.host ? 'Host' : '') + (p.user ? (p.host ? ' · ' : '') + '@' + p.user : p.host ? '' : 'Ospite') })),
        h('span', { class: 'icons', text: (p.mic ? '' : '🔇') + (p.cam ? '' : ' 🚫') + (p.screen ? ' 🖥️' : '') }),
        M.isHost && !p.host ? h('button', { class: 'btn small', type: 'button', text: 'Rimuovi', onclick: () => hostKick(p.pid) }) : null
      )
    );
  }
  $('#room-count').textContent = `${M.roster.length} ${M.roster.length === 1 ? 'partecipante' : 'partecipanti'}`;
  if (M.isHost) {
    const lobby = $('#lobby-list');
    lobby.textContent = '';
    if (!M.knocks.size) lobby.append(h('div', { class: 'empty', text: 'Nessuno in attesa' }));
    for (const k of M.knocks.values()) {
      lobby.append(
        h(
          'div',
          { class: 'person' },
          h('div', { class: 'p-name' }, k.name, h('div', { class: 'p-sub', text: k.user ? '@' + k.user + ' (verificato dal server)' : 'Ospite' })),
          h('button', { class: 'btn small primary', type: 'button', text: 'Fai entrare', onclick: () => hostAdmit(k.pid) }),
          h('button', { class: 'btn small', type: 'button', text: 'Rifiuta', onclick: () => hostDeny(k.pid) })
        )
      );
    }
    const badge = $('#lobby-badge');
    badge.hidden = !M.knocks.size;
    badge.textContent = M.knocks.size;
  }
  // aggiorna le etichette dei riquadri
  for (const p of M.roster) {
    const id = p.pid === (M.isHost ? 'host' : M.pid) ? 'local' : p.streamId;
    const t = id && M.tiles.get(id);
    if (t) setTileLabel(t, id === 'local' ? p.name + ' (tu)' : p.name, p);
  }
  if (!M.isHost && M.roster.length) {
    // riquadri per chi e' arrivato, via quelli di chi e' uscito
    const live = new Set(M.roster.map((p) => p.streamId));
    for (const p of M.roster) {
      const st = M.remoteStreams.get(p.streamId);
      if (st && p.pid !== M.pid && !M.tiles.has(p.streamId)) setTileLabel(addTile(p.streamId, st, p.name), p.name, p);
    }
    for (const id of [...M.tiles.keys()]) if (id !== 'local' && !live.has(id)) removeTile(id);
    for (const id of [...M.remoteStreams.keys()]) if (!live.has(id)) M.remoteStreams.delete(id);
  }
}

// ======================================================================= host
async function hostKnock(m) {
  let name;
  try {
    name = String((await C.open(M.key, m.data, 'knock:' + M.room)).name || '').slice(0, 40) || 'Ospite';
  } catch {
    return wsSend({ t: 'meet-deny', pid: m.pid }); // non conosce il segreto del link
  }
  M.knocks.set(m.pid, { pid: m.pid, name, user: m.user });
  if ($('#auto-admit').checked) return hostAdmit(m.pid);
  sounds.play('ring');
  toast(`${name} vuole entrare nella riunione`, () => $('[data-tab=people]').click());
  renderSide();
}

function hostAdmit(pid) {
  const k = M.knocks.get(pid);
  if (!k) return;
  M.knocks.delete(pid);
  if (M.guests.size + 1 >= MAX_PARTICIPANTS) {
    wsSend({ t: 'meet-deny', pid });
    toast(`Riunione piena: massimo ${MAX_PARTICIPANTS} partecipanti`);
    return renderSide();
  }
  wsSend({ t: 'meet-admit', pid });
  const link = new PeerLink({
    polite: false,
    iceServers: M.iceServers,
    sendSignal: async (payload) => wsSend({ t: 'meet-signal', pid, data: await C.seal(M.key, payload, `meet:${M.room}:h>${pid}`) }),
  });
  const g = { pid, name: k.name, user: k.user, link, stream: null, streamId: null, ready: false, mic: true, cam: true, screen: false, forwards: new Map(), fwdIds: new Map() };
  M.guests.set(pid, g);
  // l'host manda subito il proprio audio/video
  link.addMedia(M.local);
  if (M.screenTrack) link.replaceVideo(M.screenTrack);
  link.addEventListener('message', (e) => hostOnGuestMessage(g, e.detail));
  link.addEventListener('track', (e) => hostOnGuestTrack(g, e.detail));
  link.addEventListener('close', () => M.guests.get(pid) === g && hostRemoveGuest(pid, 'left'));
  link.addEventListener('state', (e) => e.detail === 'failed' && link.close());
  renderSide();
}

function hostDeny(pid) {
  M.knocks.delete(pid);
  wsSend({ t: 'meet-deny', pid });
  renderSide();
}

function hostKick(pid) {
  const g = M.guests.get(pid);
  if (!g) return;
  g.link.send(JSON.stringify({ t: 'kicked' }));
  wsSend({ t: 'meet-kick', pid });
  hostRemoveGuest(pid, 'kicked');
}

function hostOnGuestMessage(g, raw) {
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (m.s || m.fr) return; // formato del messenger, non usato qui
  switch (m.t) {
    case 'hello':
      if (g.ready) return;
      g.ready = true;
      g.streamId = String(m.streamId || '').slice(0, 64);
      Object.assign(g, pickState(m));
      g.link.send(JSON.stringify({ t: 'welcome', pid: g.pid }));
      // inoltra al nuovo arrivato i flussi di chi e' gia' dentro
      for (const o of M.guests.values()) if (o !== g && o.stream) for (const tr of o.stream.getTracks()) forward(o, g, tr);
      // e il nuovo arrivato a chi e' gia' dentro
      if (g.stream) for (const tr of g.stream.getTracks()) for (const o of M.guests.values()) if (o !== g && o.ready) forward(g, o, tr);
      systemLine(`${g.name} è entrato nella riunione.`);
      sounds.play('online');
      hostBroadcastRoster();
      break;
    case 'chat':
      if (typeof m.text === 'string' && m.text.trim()) hostChat(g.pid, m.text.trim().slice(0, 4000));
      break;
    case 'state':
      Object.assign(g, pickState(m));
      hostBroadcastRoster();
      break;
    case 'bye':
      hostRemoveGuest(g.pid, 'left');
      break;
  }
}

function pickState(m) {
  return { mic: !!m.mic, cam: !!m.cam, screen: !!m.screen };
}

function hostOnGuestTrack(g, { track, stream }) {
  g.stream = stream;
  if (!g.streamId) g.streamId = stream.id;
  addTile(stream.id, stream, g.name);
  renderSide();
  if (!g.ready) return;
  for (const o of M.guests.values()) if (o !== g && o.ready) forward(g, o, track);
}

// L'host rimanda la traccia di "src" a "dst": e' cosi' che la riunione resta
// tutta nel suo browser, senza server multimediali.
function forward(src, dst, track) {
  if (dst.link.closed) return;
  let ids = src.fwdIds.get(dst.pid);
  if (!ids) src.fwdIds.set(dst.pid, (ids = new Set()));
  if (ids.has(track.id)) return;
  ids.add(track.id);
  const sender = dst.link.pc.addTrack(track, src.stream);
  if (!src.forwards.has(dst.pid)) src.forwards.set(dst.pid, []);
  src.forwards.get(dst.pid).push(sender);
}

function hostRemoveGuest(pid, why) {
  const g = M.guests.get(pid);
  M.knocks.delete(pid);
  if (!g) return renderSide();
  M.guests.delete(pid);
  for (const o of M.guests.values()) {
    for (const s of g.forwards.get(o.pid) || []) {
      try {
        o.link.pc.removeTrack(s);
      } catch {}
    }
    o.forwards.delete(pid);
    o.fwdIds.delete(pid);
  }
  if (!g.link.closed) g.link.close();
  if (g.stream) removeTile(g.stream.id);
  if (g.ready) systemLine(why === 'kicked' ? `${g.name} è stato rimosso.` : `${g.name} è uscito.`);
  hostBroadcastRoster();
}

function hostRoster() {
  M.hostEntry = M.hostEntry || { pid: 'host', host: true };
  Object.assign(M.hostEntry, { name: M.name, user: M.user, streamId: M.local.id, ...myState() });
  return [M.hostEntry, ...[...M.guests.values()].filter((g) => g.ready).map((g) => ({ pid: g.pid, name: g.name, user: g.user, streamId: g.streamId, mic: g.mic, cam: g.cam, screen: g.screen }))];
}

function hostBroadcastRoster() {
  M.roster = hostRoster();
  const msg = JSON.stringify({ t: 'roster', roster: M.roster });
  for (const g of M.guests.values()) if (g.ready) g.link.send(msg);
  renderSide();
}

function hostChat(pid, text) {
  const from = pid === 'host' ? { name: M.name } : M.guests.get(pid);
  if (!from) return;
  const c = { t: 'chat', id: C.randomId(), pid, name: from.name, text, ts: Date.now() };
  const msg = JSON.stringify(c);
  for (const g of M.guests.values()) if (g.ready) g.link.send(msg);
  showChat(c);
}

// ======================================================================= ospite
function guestStart() {
  notice('Collegamento diretto con l\'host...');
  const link = (M.link = new PeerLink({
    polite: true,
    passive: true,
    iceServers: M.iceServers,
    sendSignal: async (payload) => wsSend({ t: 'meet-signal', data: await C.seal(M.key, payload, `meet:${M.room}:${M.pid}>h`) }),
  }));
  // Il microfono/webcam si aggiungono dopo il primo scambio con l'host, e il
  // saluto parte solo a rinegoziazione finita: cosi' l'host non inizia a
  // inoltrare gli altri partecipanti mentre l'ospite sta ancora offrendo
  // (offerte incrociate che in Chrome possono bloccare la ricezione video).
  link.addEventListener('open', async () => {
    if (M.local.getTracks().length) {
      link.addMedia(M.local);
      await negotiated(link.pc);
    }
    link.send(JSON.stringify({ t: 'hello', streamId: M.local.id, ...myState() }));
  });
  link.addEventListener('message', (e) => guestOnMessage(e.detail));
  link.addEventListener('track', (e) => {
    const { stream } = e.detail;
    M.remoteStreams.set(stream.id, stream);
    const p = M.roster.find((x) => x.streamId === stream.id);
    addTile(stream.id, stream, p ? p.name : '...');
    stream.onremovetrack = () => !stream.getTracks().length && removeTile(stream.id);
    if (p) renderSide();
  });
  link.addEventListener('close', () => end('Collegamento con l\'host perso: la riunione è terminata.'));
  link.addEventListener('state', (e) => e.detail === 'failed' && link.close());
  setTimeout(() => !M.joined && !M.ended && end('Non riesco a collegarmi direttamente all\'host. Potrebbe servire un server TURN.'), 30000);
}

function negotiated(pc) {
  return new Promise((resolve) => {
    const check = () => {
      const ok = pc.signalingState === 'stable' && pc.getTransceivers().every((t) => !t.sender.track || (t.currentDirection || '').includes('send'));
      if (ok) {
        pc.removeEventListener('signalingstatechange', check);
        resolve();
      }
    };
    pc.addEventListener('signalingstatechange', check);
    setTimeout(check, 100);
    setTimeout(resolve, 8000);
  });
}

function guestOnMessage(raw) {
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  switch (m.t) {
    case 'welcome':
      if (!M.joined) {
        enterRoom();
        systemLine('Sei entrato nella riunione.');
        sounds.play('online');
      }
      break;
    case 'roster':
      if (Array.isArray(m.roster)) {
        const before = new Set(M.roster.map((p) => p.pid));
        M.roster = m.roster.slice(0, 32).map((p) => ({ ...p, name: String(p.name || '?').slice(0, 40) }));
        if (before.size) {
          for (const p of M.roster) if (!before.has(p.pid) && p.pid !== M.pid) systemLine(`${p.name} è entrato nella riunione.`);
          const now = new Set(M.roster.map((p) => p.pid));
          for (const pid of before) if (!now.has(pid)) systemLine('Un partecipante è uscito.');
        }
        renderSide();
      }
      break;
    case 'chat':
      showChat({ ...m, name: String(m.name || '?').slice(0, 40), text: String(m.text || '') });
      break;
    case 'kicked':
      end('Sei stato rimosso dalla riunione.');
      break;
  }
}

// ======================================================================= toast
function toast(text, onclick) {
  const t = h('div', { class: 'toast' }, String(text).slice(0, 160));
  t.addEventListener('click', () => {
    t.remove();
    onclick && onclick();
  });
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 6000);
}
