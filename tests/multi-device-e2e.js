// Stesso utente online su due dispositivi: ogni coppia di dispositivi deve avere UN
// collegamento P2P stabile, e messaggi, chiamate e file devono funzionare su entrambi.
// Avvia da solo un server su una porta libera: npm run test:multi
const { chromium } = require('playwright-core');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = Number(process.env.PORT) || 8091;
const BASE = `http://localhost:${PORT}`;
// I nomi decidono chi fa la prima offerta WebRTC: scambiandoli si prova il ruolo opposto.
const [SOLO, DUO] = (process.env.NAMES || 'alice,bob').split(',');
const QUIET_MS = 25000; // piu' del watchdog dei collegamenti incastrati (20 s)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trillo-multi-'));
const log = (...a) => console.log(`[multi ${SOLO}/${DUO}]`, ...a);
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const assert = (ok, msg) => {
  if (!ok) throw new Error(msg);
};

async function device(browser, user, mode, label) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone', 'camera'] });
  await ctx.addInitScript(() => {
    window.__pcs = [];
    const Native = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Native {
      constructor(...a) {
        super(...a);
        window.__pcs.push(this);
      }
    };
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => log(label, 'PAGEERROR', e.message));
  await page.goto(BASE);
  await page.click(`#auth .tab[data-mode=${mode}]`);
  await page.fill('[name=username]', user);
  await page.fill('[name=password]', 'password-' + user);
  if (mode === 'register') {
    await page.fill('[name=displayName]', cap(user));
    await page.fill('[name=password2]', 'password-' + user);
  }
  await page.click('#auth-submit');
  await page.waitForSelector('#conn-dot.ok');
  return {
    ctx,
    page,
    label,
    created: () => page.evaluate(() => window.__pcs.length),
    connected: () => page.evaluate(() => window.__pcs.filter((p) => p.connectionState === 'connected').length),
    waitConnected: (n) => page.waitForFunction((k) => window.__pcs.filter((p) => p.connectionState === 'connected').length === k, n, { timeout: 30000 }),
    send: async (text) => {
      await page.fill('.chat-window textarea', text);
      await page.press('.chat-window textarea', 'Enter');
    },
    sees: (text) => page.waitForSelector(`.messages >> text=${text}`, { timeout: 15000 }),
  };
}

async function stable(devs, ms) {
  const before = await Promise.all(devs.map((d) => d.created()));
  await new Promise((r) => setTimeout(r, ms));
  const after = await Promise.all(devs.map((d) => d.created()));
  log(`connessioni create in ${ms / 1000} s:`, devs.map((d, i) => `${d.label} ${before[i]}→${after[i]}`).join(', '));
  assert(before.join() === after.join(), 'le connessioni vengono ricreate di continuo');
}

(async () => {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT, DATA_FILE: path.join(dir, 'server.json'), ICE_SERVERS: '[]' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  process.on('exit', () => server.kill());
  await new Promise((res, rej) => {
    server.stdout.once('data', res);
    server.once('exit', () => rej(new Error('server non partito')));
  });
  const browser = await chromium.launch({
    executablePath: process.env.CHROME || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });

  const A = await device(browser, SOLO, 'register', 'A');
  const B1 = await device(browser, DUO, 'register', 'B1');
  await A.page.click('#btn-add');
  const link = await A.page.inputValue('.link-box');
  await A.page.click('.modal-close');
  await B1.page.goto(link);
  await B1.page.click('.modal-body >> text=Accetta');
  await A.page.click(`.contact >> text=${cap(DUO)}`);
  await A.page.waitForSelector('.chat-window .link-state.p2p', { timeout: 20000 });
  log('un dispositivo per parte: P2P ok');

  const B2 = await device(browser, DUO, 'login', 'B2');
  await B2.page.click(`.contact >> text=${cap(SOLO)}`);
  await Promise.all([new Promise((r) => setTimeout(r, 4000)), B2.page.waitForSelector('.chat-window .link-state.p2p', { timeout: 20000 })]);
  await stable([A, B1, B2], QUIET_MS);
  await Promise.all([A.waitConnected(2), B1.waitConnected(1), B2.waitConnected(1)]);
  log('due dispositivi: un collegamento stabile per ciascuno');

  await A.send('Ciao a tutti e due');
  await Promise.all([B1.sees('Ciao a tutti e due'), B2.sees('Ciao a tutti e due')]);
  await A.page.waitForSelector('.msg.out .tick >> text=✓✓');
  await B2.send('Rispondo dal secondo');
  await A.sees('Rispondo dal secondo');
  log('messaggi ok');

  // file: offerto a entrambi, ognuno puo' scaricarlo
  const file = path.join(dir, 'prova.txt');
  fs.writeFileSync(file, 'contenuto segreto '.repeat(20000));
  await A.page.setInputFiles('.chat-window .file-input', file);
  for (const d of [B2, B1]) {
    await d.page.click('.file-card >> text=Accetta');
    await d.page.waitForSelector('.file-card >> text=Ricevuto ✓', { timeout: 20000 });
    const href = await d.page.getAttribute('.file-card a[download]', 'href');
    const size = await d.page.evaluate(async (u) => (await (await fetch(u)).blob()).size, href);
    assert(size === fs.statSync(file).size, 'file incompleto su ' + d.label);
  }
  await A.page.waitForSelector('.file-card >> text=Inviato ✓');
  log('file ok su entrambi');

  // chiamata: squillano tutti e due, risponde uno, l'altro smette
  const pcs = await A.created();
  const video = (p) => p.waitForFunction(() => document.querySelector('.remote-video').videoWidth > 0, null, { timeout: 20000 });
  for (const [answer, other] of [[B2, B1], [B1, B2]]) {
    await A.page.click('.chat-window [data-act=video]');
    await Promise.all([B1, B2].map((d) => d.page.waitForSelector('.call-controls >> text=📹 Rispondi')));
    await answer.page.click('.call-controls >> text=📹 Rispondi');
    await other.page.waitForSelector('.call-area', { state: 'hidden' });
    await Promise.all([video(A.page), video(answer.page)]);
    await A.page.click('.call-controls >> text=⏹ Chiudi');
    await answer.page.waitForSelector('.call-area', { state: 'hidden' });
    await A.page.waitForSelector('.call-area', { state: 'hidden' });
    log(`videochiamata ok, ha risposto ${answer.label}`);
  }
  // rifiuto da un dispositivo: smette anche l'altro
  await A.page.click('.chat-window [data-act=audio]');
  await Promise.all([B1, B2].map((d) => d.page.waitForSelector('.call-controls >> text=Rifiuta')));
  await B1.page.click('.call-controls >> text=Rifiuta');
  await Promise.all([A, B2].map((d) => d.page.waitForSelector('.call-area', { state: 'hidden' })));
  assert((await A.created()) === pcs, 'le chiamate hanno ricreato i collegamenti');
  log('rifiuto ok');

  // anche l'altro utente apre un secondo dispositivo: ogni coppia ha il suo collegamento
  const A2 = await device(browser, SOLO, 'login', 'A2');
  await Promise.all([A.waitConnected(2), A2.waitConnected(2), B1.waitConnected(2), B2.waitConnected(2)]);
  await B1.send('Ora siamo in quattro');
  await A.sees('Ora siamo in quattro');
  await A2.page.click(`.contact >> text=${cap(DUO)}`);
  await A2.sees('Ora siamo in quattro');
  log('due dispositivi per parte ok');

  // un dispositivo si chiude: gli altri restano collegati, senza tentativi a vuoto
  await B2.ctx.close();
  await Promise.all([A.waitConnected(1), A2.waitConnected(1)]);
  await stable([A, A2, B1], QUIET_MS);
  await A.page.waitForSelector('.chat-window .link-state.p2p');
  await A.send('Sei rimasto solo');
  await B1.sees('Sei rimasto solo');
  // ...e ricaricando la pagina il collegamento riparte
  await B1.page.reload();
  await Promise.all([A.waitConnected(1), A2.waitConnected(1), B1.waitConnected(2)]);
  log('chiusura e ricarica ok');

  await browser.close();
  log('TUTTO OK');
  process.exit(0);
})().catch((e) => {
  console.error(`[multi ${SOLO}/${DUO}] FALLITO`, e);
  process.exit(1);
});
