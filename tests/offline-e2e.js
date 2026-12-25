// Avvio senza server: l'app gia' usata su un dispositivo si apre, sblocca le chiavi e
// mostra amici, gruppi e cronologia anche se il server non c'e'; poi si ricollega da sola.
// Un proxy davanti al server finge i tre guasti possibili:
//   closed = connessione rifiutata, hang = nessuna risposta (server spento), 502 = nginx senza Trillo.
// Avvia tutto da solo (SERVER_CMD per il server Rust):  npm run test:offline
const { chromium } = require('playwright-core');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { NODE, sleep, startServer } = require('./server-lib');

const PORT = 8290;
const PROXY = 8291;
const BASE = `http://localhost:${PROXY}/trillo/`;
const DATA_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trillo-offline-')), 'server.json');
const SHOTS = process.env.SHOTS;
const log = (...a) => console.log('[offline]', ...a);
const check = (ok, what) => {
  if (!ok) throw new Error(what);
};

// ------------------------------------------------------------ proxy con guasti
let mode = 'ok';
let mute = false;
const socks = new Set();
const proxy = http.createServer((req, res) => {
  if (mode === 'closed') return req.socket.destroy();
  if (mode === 'hang') return;
  if (mode === '502') return res.writeHead(502, { 'Content-Type': 'text/html' }).end('<h1>502 Bad Gateway</h1>');
  const up = http.request({ port: PORT, path: req.url.slice(7), method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on('error', () => res.destroy());
  req.pipe(up);
});
proxy.on('connection', (s) => {
  socks.add(s);
  s.on('error', () => {});
  s.on('close', () => socks.delete(s));
});
proxy.on('upgrade', (req, sock, head) => {
  if (mode === 'hang') return;
  if (mode !== 'ok') return sock.destroy();
  const up = net.connect(PORT, 'localhost', () => {
    up.write(`${req.method} ${req.url.slice(7)} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
    up.write(head);
    sock.pipe(up);
    up.on('data', (d) => mute || sock.write(d)); // mute: le conferme del server si perdono
  });
  up.on('error', () => sock.destroy());
  up.on('close', () => sock.destroy());
  sock.on('close', () => up.destroy());
});
function setMode(m) {
  mode = m;
  for (const s of socks) s.destroy(); // anche i collegamenti gia' aperti cadono
}

// ------------------------------------------------------------ utenti
async function newUser(browser, name) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const U = { ctx, name };
  await openApp(U);
  await U.page.click('#auth .tab[data-mode=register]');
  await U.page.fill('[name=username]', name);
  await U.page.fill('[name=displayName]', name[0].toUpperCase() + name.slice(1));
  await U.page.fill('[name=password]', 'password-' + name);
  await U.page.fill('[name=password2]', 'password-' + name);
  await U.page.click('#auth-submit');
  await U.page.waitForSelector('#conn-dot.ok');
  await U.page.evaluate(() => navigator.serviceWorker.ready.then(() => {}));
  return U;
}
// chiude la scheda e la riapre, come chi riapre l'app
async function openApp(U, hash = '') {
  if (U.page) await U.page.close();
  U.page = await U.ctx.newPage();
  U.errors = [];
  U.page.setDefaultTimeout(15000);
  U.page.on('pageerror', (e) => U.errors.push(e.message));
  await U.page.goto(BASE + hash);
}
const chat = (name) => `.chat-window:has(.title:text-is("${name}"))`;
const BOB = chat('Bob - Conversazione');
const ALICE = chat('Alice - Conversazione');
const GROUP = chat('Gita al lago - Gruppo');
async function say(U, win, text) {
  await U.page.fill(`${win} textarea`, text);
  await U.page.press(`${win} textarea`, 'Enter');
}

(async () => {
  const cmd = process.env.SERVER_CMD || NODE;
  let server = await startServer(cmd, PORT, { DATA_FILE });
  await new Promise((r) => proxy.listen(PROXY, r));
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  try {
    const A = await newUser(browser, 'alice');
    const B = await newUser(browser, 'bob');
    await A.page.click('#btn-add');
    const link = await A.page.inputValue('.link-box');
    await A.page.click('.modal-close');
    await B.page.goto(link);
    await B.page.click('.modal-body >> text=Accetta');
    await A.page.click('.c-name:text-is("Bob")');
    await A.page.waitForSelector(`${BOB} .link-state.p2p:has-text("PQ")`, { timeout: 20000 });
    await say(A, BOB, 'Messaggio di prima');
    await B.page.waitForSelector(`${ALICE} .msg.in:has-text("Messaggio di prima")`);
    await A.page.click('#btn-group');
    await A.page.fill('.modal-body input[placeholder="Nome del gruppo"]', 'Gita al lago');
    await A.page.check('.modal-body input[value=bob]');
    await A.page.click('.modal-body >> text=Crea gruppo');
    await A.page.waitForSelector(`${GROUP} .link-state >> text=gruppo cifrato`);
    await say(A, GROUP, 'Si parte alle nove');
    await A.page.waitForSelector(`${GROUP} .msg.out:has-text("Si parte") .tick:text-is("✓")`);
    await sleep(1500); // la copia locale si aggiorna dopo un secondo
    log('preparati: due amici, un gruppo, qualche messaggio');

    // ---- il server cade con l'app aperta: il P2P gia' attivo continua
    setMode('closed');
    await A.page.waitForSelector('#offline-banner:not([hidden])', { timeout: 10000 });
    await say(A, BOB, 'Il server non serve');
    await B.page.waitForSelector(`${ALICE} .msg.in:has-text("Il server non serve")`);
    log('server caduto: la chat P2P aperta continua');

    // ---- riapertura dell'app con ciascun guasto
    for (const m of ['closed', 'hang', '502']) {
      // il service worker ricorda il guasto per 15 s: lo fermiamo, cosi' ogni caso parte da zero
      const cdp = await A.ctx.newCDPSession(A.page);
      await cdp.send('ServiceWorker.enable');
      await cdp.send('ServiceWorker.stopAllWorkers');
      setMode(m);
      const t = Date.now();
      await openApp(A);
      await A.page.waitForSelector('.contact.offline .c-name:text-is("Bob")', { timeout: 15000 });
      const ms = Date.now() - t;
      check(m !== 'hang' || ms > 3500, 'il guasto "hang" non e\' stato provato davvero');
      check(ms < 8000, `apertura troppo lenta: ${ms} ms`);
      check(await A.page.isHidden('#auth'), 'chiede la password senza server');
      check((await A.page.inputValue('#me-name')) === 'Alice', 'profilo mancante');
      await A.page.click('.c-name:text-is("Bob")');
      await A.page.waitForSelector(`${BOB} .messages >> text=Messaggio di prima`);
      await A.page.waitForSelector(`${BOB} .link-state >> text=senza server`);
      await A.page.click('.c-name:text-is("Gita al lago")');
      await A.page.waitForSelector(`${GROUP} .messages >> text=Si parte alle nove`);
      await A.page.waitForSelector('#offline-banner:not([hidden])', { timeout: 6000 });
      // le chiavi: numero di sicurezza e chiave ibrida sono disponibili senza server
      await A.page.click('.c-name:text-is("Bob")');
      await A.page.click(`${BOB} [data-act=info]`);
      await A.page.waitForFunction(() => /\d{5} \d{5} \d{5}/.test(document.querySelector('.modal-body').textContent));
      await A.page.click('.modal-close');
      check(!A.errors.length, 'errori nella pagina: ' + A.errors);
      if (SHOTS) await A.page.screenshot({ path: `${SHOTS}/offline-${m}.png` });
      log(`guasto "${m}": app aperta in ${ms} ms con amici, gruppo, cronologia e chiavi`);
    }

    // ---- da una notifica, sempre senza server
    setMode('closed');
    await openApp(A, '#chat=bob');
    await A.page.waitForSelector(`${BOB} .messages >> text=Messaggio di prima`);
    log('apertura da una notifica: chat giusta');

    // ---- senza server non si puo' cambiare nome, e uscire chiede conferma
    await A.page.fill('#me-name', 'Alicia');
    await A.page.press('#me-name', 'Enter');
    await A.page.waitForSelector('#toasts >> text=solo quando il server risponde');
    check((await A.page.inputValue('#me-name')) === 'Alice', 'nome cambiato solo in apparenza');
    await A.page.click('#btn-menu');
    await A.page.click('.modal-body >> text="Esci"');
    await A.page.waitForSelector('.modal-body >> text=non potrai rientrare');
    await A.page.click('.modal-close');

    // ---- scritti senza server: restano in attesa, anche riaprendo l'app
    await A.page.click('.c-name:text-is("Bob")');
    for (const t of ['In coda uno', 'In coda due', 'Da cancellare', 'In coda tre']) {
      await say(A, BOB, t);
      await A.page.waitForSelector(`${BOB} .msg.out:has-text("${t}") .tick:has-text("in attesa")`);
    }
    await A.page.setInputFiles(`${BOB} .file-input`, { name: 'foto.txt', mimeType: 'text/plain', buffer: Buffer.from('contenuto del file') });
    await A.page.waitForSelector(`${BOB} .file-card:has-text("foto.txt"):has-text("Parte appena")`);
    await A.page.setInputFiles(`${BOB} .file-input`, { name: 'segreta.txt', mimeType: 'text/plain', buffer: Buffer.from('non spedire') });
    await A.page.waitForSelector(`${BOB} .file-card:has-text("segreta.txt"):has-text("Parte appena")`);
    await A.page.click('.c-name:text-is("Gita al lago")');
    await say(A, GROUP, 'Gruppo in coda');
    await A.page.setInputFiles(`${GROUP} .file-input`, { name: 'mappa.txt', mimeType: 'text/plain', buffer: Buffer.from('mappa') });
    await A.page.waitForSelector(`${GROUP} .msg.out.file .tick:has-text("in attesa")`);
    await openApp(A, '#chat=bob');
    await A.page.waitForSelector(`${BOB} .msg.out:has-text("In coda tre") .tick:has-text("in attesa")`);
    // cancellati prima di partire: spariscono e basta, nessuno da avvisare
    for (const t of ['Da cancellare', 'segreta.txt']) {
      const m = `${BOB} .msg.out:has-text("${t}")`;
      await A.page.hover(m);
      await A.page.click(`${m} .del-btn`);
      await A.page.waitForSelector('#modal >> text=non verrà spedito');
      await A.page.click('#modal .actions button:text-is("Elimina")');
      await A.page.waitForSelector(m, { state: 'detached' });
    }
    check((await A.page.locator(`${BOB} .msg.deleted`).count()) === 0, 'segnaposto per un messaggio mai partito');
    log('scritti senza server: in attesa, anche dopo aver riaperto l\'app');

    // ---- il server torna: ricollegamento da solo, senza ricaricare
    setMode('ok');
    await A.page.waitForSelector('#conn-dot.ok', { timeout: 45000 });
    check(await A.page.isHidden('#offline-banner'), 'avviso rimasto acceso');
    await B.page.waitForSelector(`${ALICE} .msg.in:has-text("In coda tre")`, { timeout: 45000 });
    const got = await B.page.$$eval(`${ALICE} .msg.in.text .body`, (l) => l.map((x) => x.textContent).filter((t) => /In coda|cancellare/.test(t)));
    check(got.join() === 'In coda uno,In coda due,In coda tre', 'coda sbagliata: ' + got);
    await B.page.click('.c-name:text-is("Gita al lago")');
    await B.page.waitForSelector(`${GROUP} .msg.in:has-text("Gruppo in coda")`);
    await B.page.waitForSelector(`${GROUP} .msg.in:has-text("mappa.txt")`);
    await B.page.click('.c-name:text-is("Alice")');
    await B.page.click(`${ALICE} .file-card:has-text("foto.txt") >> text=Accetta`, { timeout: 60000 });
    await B.page.waitForSelector(`${ALICE} .file-card:has-text("foto.txt"):has-text("Ricevuto")`);
    check((await B.page.locator('text=segreta.txt').count()) === 0 && (await B.page.locator(`${ALICE} .msg.deleted`).count()) === 0, 'bob sa dei messaggi cancellati prima di partire');
    await A.page.waitForFunction(() => ![...document.querySelectorAll('.msg.out')].some((m) => /attesa|…/.test(m.querySelector('.tick')?.textContent || '')));
    const left = await A.page.evaluate(async () => {
      const db = await new Promise((r) => (indexedDB.open('trillo-alice').onsuccess = (e) => r(e.target.result)));
      return new Promise((r) => (db.transaction('kv').objectStore('kv').get('outbox').onsuccess = (e) => r(e.target.result)));
    });
    check(left.length === 0, 'coda non svuotata: ' + left);
    log('server tornato: testi in ordine, gruppo e file partiti da soli, quello cancellato no');
    await A.page.waitForSelector(`${BOB} .link-state.p2p`, { timeout: 60000 });
    await say(A, BOB, 'Eccomi di nuovo');
    await B.page.waitForSelector(`${ALICE} .msg.in:has-text("Eccomi di nuovo")`);
    log('server tornato: ricollegata da sola, P2P e messaggi ok');

    // ---- il server riceve ma la conferma si perde: si rispedisce, senza doppioni
    await A.page.click('.c-name:text-is("Gita al lago")');
    mute = true;
    await say(A, GROUP, 'Conferma persa');
    await sleep(500);
    check((await A.page.textContent(`${GROUP} .msg.out:has-text("Conferma persa") .tick`)) === '…', 'confermato senza conferma');
    setMode('closed');
    await A.page.waitForSelector(`${GROUP} .msg.out:has-text("Conferma persa") .tick:has-text("in attesa")`);
    mute = false;
    setMode('ok');
    await A.page.waitForSelector(`${GROUP} .msg.out:has-text("Conferma persa") .tick:text-is("✓")`, { timeout: 45000 });
    await B.page.waitForSelector(`${GROUP} .msg.in:has-text("Conferma persa")`, { timeout: 45000 });
    await sleep(1000);
    check((await B.page.locator(`${GROUP} .msg.in:has-text("Conferma persa")`).count()) === 1, 'messaggio doppio');
    log('conferma persa: rispedito, arrivato una volta sola');

    // ---- dispositivo mai usato: messaggio chiaro invece di un errore tecnico
    const ctx = await browser.newContext();
    const C = { ctx };
    await openApp(C);
    await C.page.evaluate(() => navigator.serviceWorker.ready.then(() => {}));
    setMode('502');
    await openApp(C);
    await C.page.fill('[name=username]', 'alice');
    await C.page.fill('[name=password]', 'password-alice');
    await C.page.click('#auth-submit');
    await C.page.waitForSelector('#auth-error >> text=Il server non risponde');
    log('accesso da un dispositivo nuovo senza server: spiegato');

    // ---- sessione scaduta mentre eravamo senza server: fuori tutto, poi si rientra
    setMode('closed');
    await openApp(A, '#chat=bob');
    await A.page.waitForSelector(`${BOB} .messages >> text=Messaggio di prima`);
    await sleep(600);
    await server.stop();
    const db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const [k, s] of Object.entries(db.sessions)) if (s.username === 'alice') delete db.sessions[k];
    fs.writeFileSync(DATA_FILE, JSON.stringify(db));
    server = await startServer(cmd, PORT, { DATA_FILE });
    setMode('ok');
    await A.page.waitForSelector('#auth-error >> text=Sessione scaduta', { timeout: 45000 });
    check((await A.page.locator('.chat-window').count()) === 0, 'chat ancora aperte dopo la scadenza');
    await A.page.fill('[name=username]', 'alice');
    await A.page.fill('[name=password]', 'password-alice');
    await A.page.click('#auth-submit');
    await A.page.click('.c-name:text-is("Bob")');
    await A.page.waitForSelector(`${BOB} .messages >> text=Eccomi di nuovo`);
    check(!A.errors.length, 'errori nella pagina: ' + A.errors);
    log('sessione scaduta: accesso richiesto, poi tutto al suo posto');
    log('TUTTO OK');
  } catch (e) {
    let n = 0;
    if (SHOTS) for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${SHOTS}/errore-${n++}.png` }).catch(() => {});
    throw e;
  } finally {
    await browser.close();
    await server.stop();
    proxy.close();
  }
  process.exit(0);
})().catch((e) => {
  console.error('FALLITO', e);
  process.exit(1);
});
