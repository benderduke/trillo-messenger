// Test della PWA dietro un percorso (/trillo/, come con nginx), delle notifiche push
// e della modalita' "app in background" sul telefono.
// Avvia da solo: server Trillo, un proxy che toglie /trillo/ e un finto servizio push HTTPS.
//   npm run test:pwa
const { chromium } = require('playwright-core');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const WebSocket = require('ws');

const PORT = 8190; // server Trillo
const PROXY = 8191; // "nginx"
const PUSHP = 8192; // finto servizio push
const BASE = `http://localhost:${PROXY}/trillo/`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'trillo-pwa-'));
const DATA_FILE = path.join(TMP, 'server.json');
const log = (...a) => console.log('[pwa]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ finto servizio push
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost', '-addext', 'basicConstraints=critical,CA:FALSE',
  '-keyout', path.join(TMP, 'k.pem'), '-out', path.join(TMP, 'c.pem')], { stdio: 'ignore' });
const pushes = [];
// chiavi dell'iscrizione finta di Bob: servono per decifrare il contenuto delle push (RFC 8291)
const uaKey = require('crypto').createECDH('prime256v1');
uaKey.generateKeys();
const uaAuth = require('crypto').randomBytes(16);
function decryptPush(body) {
  const c = require('crypto');
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const as = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const shared = uaKey.computeSecret(as);
  const ua = uaKey.getPublicKey();
  const ikm = Buffer.from(c.hkdfSync('sha256', shared, uaAuth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32));
  const key = Buffer.from(c.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(c.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = c.createDecipheriv('aes-128-gcm', key, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString());
}
https
  .createServer({ key: fs.readFileSync(path.join(TMP, 'k.pem')), cert: fs.readFileSync(path.join(TMP, 'c.pem')) }, (req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      let data = null;
      try {
        data = decryptPush(Buffer.concat(chunks));
      } catch {}
      pushes.push({ data, path: req.url, urgency: req.headers.urgency, ttl: req.headers.ttl, topic: req.headers.topic, auth: !!req.headers.authorization, enc: req.headers['content-encoding'] });
      res.writeHead(201);
      res.end();
    });
  })
  .listen(PUSHP);
const waitPush = async (n, what) => {
  for (let i = 0; i < 100 && pushes.length < n; i++) await sleep(100);
  if (pushes.length < n) throw new Error('nessuna notifica push per: ' + what);
  log('push ok:', what, JSON.stringify(pushes[n - 1]));
};

// ------------------------------------------------------------ proxy /trillo/ -> server (come nginx)
const proxy = http.createServer((req, res) => {
  if (req.url === '/trillo') return res.writeHead(301, { Location: '/trillo/' }).end();
  if (!req.url.startsWith('/trillo/')) return res.writeHead(404).end();
  const up = http.request({ port: PORT, path: req.url.slice(7), method: req.method, headers: { ...req.headers, 'x-real-ip': '10.1.2.3' } }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  req.pipe(up);
});
proxy.on('upgrade', (req, sock, head) => {
  const up = net.connect(PORT, 'localhost', () => {
    up.write(`${req.method} ${req.url.slice(7)} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
    up.write(head);
    up.pipe(sock).pipe(up);
  });
  up.on('error', () => sock.destroy());
  sock.on('error', () => up.destroy());
});
proxy.listen(PROXY);

async function newUser(browser, name, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['microphone', 'camera'],
    userAgent: mobile ? 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36' : undefined,
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => log(name, 'PAGEERROR', e.message));
  page.on('console', (m) => m.type() === 'error' && log(name, 'console', m.text()));
  await page.goto(BASE);
  await page.click('#auth .tab[data-mode=register]');
  await page.fill('[name=username]', name);
  await page.fill('[name=displayName]', name[0].toUpperCase() + name.slice(1));
  await page.fill('[name=password]', 'password-' + name);
  await page.fill('[name=password2]', 'password-' + name);
  await page.click('#auth-submit');
  await page.waitForSelector('#main:not([hidden])');
  await page.waitForSelector('#conn-dot.ok');
  return { ctx, page };
}

// finge che la pagina vada in background / torni in primo piano
const setHidden = (page, hidden) =>
  page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

(async () => {
  // SERVER_CMD: per provare il server Rust al posto di quello Node
  const [cmd, ...args] = (process.env.SERVER_CMD || `${process.execPath} server.js`).split(' ');
  const server = spawn(cmd, args, {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DATA_FILE, NODE_EXTRA_CA_CERTS: path.join(TMP, 'c.pem'), SSL_CERT_FILE: path.join(TMP, 'c.pem') },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  await sleep(800);
  const browser = await chromium.launch({
    executablePath: process.env.CHROME || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const A = await newUser(browser, 'alice');
    const B = await newUser(browser, 'bob', true);
    log('registrati sotto /trillo/');

    // ---- PWA: manifest, service worker, installabilita'
    const sw = await A.page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      const m = await (await fetch(document.querySelector('link[rel=manifest]').href)).json();
      return { scope: reg.scope, start: m.start_url, display: m.display, maskable: m.icons.filter((i) => i.purpose === 'maskable').map((i) => i.sizes) };
    });
    log('service worker e manifest', JSON.stringify(sw));
    if (sw.scope !== BASE || !sw.maskable.includes('512x512')) throw new Error('scope o icone sbagliati');
    const cdp = await A.ctx.newCDPSession(A.page);
    // il profilo di test e' "in incognito": e' l'unico motivo accettato
    const errs = (await cdp.send('Page.getInstallabilityErrors')).installabilityErrors.filter((e) => e.errorId !== 'in-incognito');
    log('installabile?', errs.length ? JSON.stringify(errs) : 'si');
    if (errs.length) throw new Error('non installabile');
    const icons = await A.page.evaluate(async () => Promise.all(['icon-maskable-512.png', 'icon-180.png', 'badge-72.png', 'sw.js'].map(async (f) => (await fetch(f)).status)));
    if (icons.some((s) => s !== 200)) throw new Error('file PWA mancanti ' + icons);

    // ---- amicizia e P2P
    await A.page.click('#btn-add');
    const link = await A.page.inputValue('.link-box');
    if (!link.startsWith(BASE + '#invite=')) throw new Error('link d\'invito senza /trillo/: ' + link);
    await A.page.click('.modal-close');
    await B.page.goto(link);
    await B.page.click('.modal-body >> text=Accetta');
    await A.page.waitForSelector('.contact >> text=Bob');
    await A.page.click('.contact >> text=Bob');
    await A.page.waitForSelector('.chat-window .link-state.p2p', { timeout: 20000 });
    log('amici, P2P ok dietro il proxy');

    // ---- il telefono di Bob si iscrive alle push (il browser di test non ha un servizio push vero:
    // usiamo un secondo socket di Bob che registra un endpoint finto)
    await sleep(400);
    const db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const token = Object.entries(db.sessions).find(([, s]) => s.username === 'bob')[0];
    const key = (await (await fetch(BASE + 'api/push-key')).json()).key;
    if (!key) throw new Error('nessuna chiave VAPID');
    const ws = new WebSocket(`ws://localhost:${PROXY}/trillo/ws?token=${token}`);
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ t: 'visibility', hidden: true, bg: true }));
    ws.send(JSON.stringify({
      t: 'push-subscribe',
      sub: { endpoint: `https://localhost:${PUSHP}/push/bob`, keys: { p256dh: uaKey.getPublicKey('base64url'), auth: uaAuth.toString('base64url') } },
    }));
    await sleep(300);

    // Bob ha l'app davanti: nessuna push
    await A.page.fill('.chat-window textarea', 'Ciao Bob, mi vedi?');
    await A.page.keyboard.press('Enter');
    await B.page.waitForSelector('.messages >> text=Ciao Bob, mi vedi?');
    await sleep(500);
    if (pushes.length) throw new Error('push inviata anche se Bob guardava l\'app');
    log('app in primo piano: niente push');

    // Bob nasconde l'app: il messaggio va in P2P, la push arriva lo stesso
    await setHidden(B.page, true);
    await sleep(300);
    await A.page.fill('.chat-window textarea', 'Sei ancora li?');
    await A.page.keyboard.press('Enter');
    await waitPush(1, 'messaggio P2P con app nascosta');
    if (pushes[0].urgency !== 'normal' || !pushes[0].auth || pushes[0].enc !== 'aes128gcm') throw new Error('push malformata');
    await A.page.click('.chat-window [data-act=nudge]');
    await waitPush(2, 'trillo');
    if (pushes[1].urgency !== 'high') throw new Error('il trillo deve essere urgente');

    // dopo 15 s in background il telefono chiude il P2P: Alice passa dal server
    await A.page.waitForSelector('.chat-window .link-state >> text=app in background', { timeout: 25000 });
    log('telefono in background: P2P chiuso, Alice lo vede');
    await A.page.fill('.chat-window textarea', 'Messaggio via server');
    await A.page.keyboard.press('Enter');
    await waitPush(3, 'messaggio via server');
    await B.page.waitForSelector('.messages >> text=Messaggio via server', { timeout: 10000 }); // il socket di Bob era ancora vivo

    // chiamata verso il telefono in background: squilla con una push, poi Bob apre l'app
    await A.page.click('.chat-window [data-act=audio]');
    await waitPush(4, 'chiamata');
    if (!/call/.test(JSON.stringify(pushes[3])) && pushes[3].urgency !== 'high') throw new Error('push di chiamata non urgente');
    await A.page.waitForSelector('.messages >> text=aspetto che apra l\'app');
    await sleep(1500);
    await setHidden(B.page, false);
    await B.page.waitForSelector('.call-controls >> text=Rispondi', { timeout: 30000 });
    log('Bob riapre l\'app: P2P ristabilito e la chiamata squilla');
    await B.page.click('.call-controls >> text=Rispondi');
    await A.page.waitForSelector('.call-status >> text=In chiamata', { timeout: 20000 });
    await A.page.click('.call-controls >> text=Chiudi');
    log('chiamata ok');

    // ---- messaggi di gruppo: notifica anche quando l'app e' nascosta
    await A.page.click('#btn-group');
    await A.page.fill('.modal-body input[placeholder="Nome del gruppo"]', 'Gita al lago');
    await A.page.check('.modal-body input[value=bob]');
    await A.page.click('.modal-body >> text=Crea gruppo');
    const gchat = '.chat-window:has(.title:text-is("Gita al lago - Gruppo"))';
    await A.page.waitForSelector(`${gchat} .link-state >> text=gruppo cifrato`);
    await B.page.waitForSelector('.contact >> text=Gita al lago', { timeout: 15000 });
    await setHidden(B.page, true);
    await sleep(300);
    const before = pushes.length;
    await A.page.fill(`${gchat} textarea`, 'Si parte alle nove');
    await A.page.keyboard.press('Enter');
    await waitPush(before + 1, 'messaggio di gruppo con app nascosta');
    if (!/^g-[0-9a-f]{20}$/.test(pushes[before].topic || '')) throw new Error('push di gruppo senza argomento del gruppo: ' + pushes[before].topic);
    const gd = pushes[before].data || {};
    if (gd.kind !== 'msg' || gd.from !== 'alice' || gd.to !== 'bob' || !/^[A-Za-z0-9_-]{24}$/.test(gd.group || '') || JSON.stringify(gd).includes('Gita'))
      throw new Error('contenuto della push di gruppo sbagliato: ' + JSON.stringify(gd));
    if (pushes[0].data?.group || pushes[0].data?.from !== 'alice') throw new Error('push a due con dati inattesi: ' + JSON.stringify(pushes[0].data));
    // le reazioni non fanno notifica
    await A.page.hover(`${gchat} .msg.out:has-text("Si parte")`);
    await A.page.click(`${gchat} .msg.out:has-text("Si parte") .react-btn`);
    await A.page.click('.react-picker >> text=👍');
    await sleep(1500);
    if (pushes.length !== before + 1) throw new Error('notifica per una reazione');
    log('messaggio di gruppo: push arrivata (reazione no)');

    ws.close();

    // ---- il service worker trasforma la push in una notifica di sistema
    const ctxN = await browser.newContext({ permissions: ['notifications'] });
    const pN = await ctxN.newPage();
    await pN.goto(BASE);
    await pN.evaluate(() => navigator.serviceWorker.ready);
    const c2 = await ctxN.newCDPSession(pN);
    const regs = [];
    c2.on('ServiceWorker.workerRegistrationUpdated', (e) => regs.push(...e.registrations));
    await c2.send('ServiceWorker.enable');
    await sleep(500);
    const reg = regs.find((r) => r.scopeURL === BASE);
    await pN.goto('about:blank'); // nessuna finestra di Trillo aperta
    await c2.send('ServiceWorker.deliverPushMessage', { origin: `http://localhost:${PROXY}`, registrationId: reg.registrationId, data: JSON.stringify({ kind: 'nudge', from: 'alice', name: 'Alice' }) });
    await sleep(800);
    await pN.goto(BASE);
    const notes = await pN.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => `${n.title}: ${n.body} [${n.tag}]`));
    log('notifica mostrata dal service worker:', JSON.stringify(notes));
    if (!notes.some((n) => n.startsWith('Alice: 📳'))) throw new Error('il service worker non ha mostrato la notifica');

    // push di gruppo: il nome del gruppo (cifrato sul server) viene dall'archivio locale
    const gid = 'AbCdEfGhIjKlMnOpQrStUvWx';
    await pN.evaluate(
      (gid) =>
        new Promise((res, rej) => {
          const r = indexedDB.open('trillo-carla', 1);
          r.onupgradeneeded = () => r.result.createObjectStore('kv');
          r.onsuccess = () => {
            const tx = r.result.transaction('kv', 'readwrite');
            tx.objectStore('kv').put({ ['g:' + gid]: 'Calcetto del giovedì' }, 'convNames');
            tx.oncomplete = () => (r.result.close(), res());
          };
          r.onerror = () => rej(r.error);
        }),
      gid
    );
    await pN.goto('about:blank');
    await c2.send('ServiceWorker.deliverPushMessage', { origin: `http://localhost:${PROXY}`, registrationId: reg.registrationId, data: JSON.stringify({ kind: 'msg', from: 'alice', name: 'Alice', group: gid, to: 'carla' }) });
    await sleep(800);
    await pN.goto(BASE);
    const gnotes = await pN.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => `${n.title}: ${n.body} [${n.tag}] ${n.data.from}`));
    log('notifica di gruppo:', JSON.stringify(gnotes));
    if (!gnotes.includes(`👪 Calcetto del giovedì: Alice ha scritto nel gruppo [trillo-g-${gid}] g:${gid}`)) throw new Error('notifica di gruppo sbagliata');
    log('TUTTO OK');
  } finally {
    await browser.close();
    server.kill();
    process.exit(process.exitCode || 0);
  }
})().catch((e) => {
  console.error('FALLITO', e);
  process.exit(1);
});
