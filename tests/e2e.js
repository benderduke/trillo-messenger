const { chromium } = require('playwright-core');
const fs = require('fs');
const BASE = process.env.BASE || 'http://localhost:8090';
const OUT = process.env.SHOTS || require('path').join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log('[e2e]', ...a);

async function newUser(browser, name) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone', 'camera'] });
  const page = await ctx.newPage();
  page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && log(name, 'console', m.type(), m.text()));
  page.on('pageerror', (e) => log(name, 'PAGEERROR', e.message));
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

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const A = await newUser(browser, 'alice');
  const B = await newUser(browser, 'bob');
  log('registrati');

  await A.page.click('#btn-add');
  const link = await A.page.inputValue('.link-box');
  log('invito', link);
  await A.page.screenshot({ path: OUT + '/1-invito.png' });
  await A.page.click('.modal-close');

  await B.page.goto(link);
  await B.page.waitForSelector('text=✓ Impronta della chiave verificata');
  await B.page.screenshot({ path: OUT + '/2-accetta.png' });
  await B.page.click('.modal-body >> text=Accetta');
  await B.page.waitForSelector('.chat-window');
  await A.page.waitForSelector('.contact >> text=Bob');
  log('amici');

  // aspetta P2P
  await B.page.waitForSelector('.chat-window .link-state.p2p', { timeout: 20000 });
  log('P2P bob ok');
  await A.page.click('.contact >> text=Bob');
  await A.page.waitForSelector('.chat-window .link-state.p2p', { timeout: 20000 });
  log('P2P alice ok');
  await A.page.waitForSelector('.chat-window .link-state >> text=🛡️ PQ', { timeout: 10000 });
  await B.page.waitForSelector('.chat-window .link-state >> text=🛡️ PQ', { timeout: 10000 });
  log('cifratura post-quantistica attiva su entrambi');

  await A.page.fill('.chat-window textarea', 'Ciao Bob :) guarda https://example.com');
  await A.page.keyboard.press('Enter');
  await B.page.waitForSelector('.messages >> text=Ciao Bob 🙂');
  await A.page.waitForSelector('.msg.out .tick >> text=✓✓');
  log('testo consegnato');

  await B.page.click('.chat-window [data-act=nudge]');
  await A.page.waitForSelector('.messages >> text=Bob ti ha mandato un trillo!');
  log('trillo ok');

  // file
  fs.writeFileSync('/tmp/prova.txt', 'contenuto segreto '.repeat(20000));
  await A.page.setInputFiles('.chat-window .file-input', '/tmp/prova.txt');
  await B.page.waitForSelector('.file-card >> text=Accetta');
  await B.page.click('.file-card >> text=Accetta');
  await B.page.waitForSelector('.file-card >> text=Ricevuto ✓', { timeout: 20000 });
  await A.page.waitForSelector('.file-card >> text=Inviato ✓');
  const href = await B.page.getAttribute('.file-card a[download]', 'href');
  const size = await B.page.evaluate(async (u) => (await (await fetch(u)).blob()).size, href);
  log('file ricevuto, byte', size, 'attesi', fs.statSync('/tmp/prova.txt').size);

  // vocale
  await A.page.click('.chat-window [data-act=voice]');
  await A.page.waitForTimeout(2000);
  await A.page.click('.chat-window [data-act=voice]');
  await B.page.waitForSelector('.msg.voice audio', { timeout: 10000 });
  log('vocale ok');

  // videochiamata
  await A.page.click('.chat-window [data-act=video]');
  await B.page.waitForSelector('.call-controls >> text=📹 Rispondi');
  await B.page.click('.call-controls >> text=📹 Rispondi');
  const vw = async (p) => p.waitForFunction(() => document.querySelector('.remote-video').videoWidth > 0, null, { timeout: 20000 });
  await vw(A.page);
  await vw(B.page);
  await A.page.waitForTimeout(1500);
  log('video ok su entrambi');
  await A.page.screenshot({ path: OUT + '/3-videochiamata.png' });
  await B.page.screenshot({ path: OUT + '/3b-videochiamata-bob.png' });
  await A.page.click('.call-controls >> text=⏹ Chiudi');
  await B.page.waitForSelector('.messages >> text=Videochiamata terminata');
  log('chiamata chiusa');

  // messaggio con amico offline
  await B.page.close();
  await A.page.waitForSelector('.chat-window .link-state:not(.p2p)', { timeout: 15000 });
  await A.page.fill('.chat-window textarea', 'Messaggio mentre sei offline');
  await A.page.keyboard.press('Enter');
  await A.page.waitForSelector('.msg.out .tick >> text=in coda', { timeout: 10000 });
  log('in coda sul server');
  await A.page.waitForTimeout(600); // il server salva su disco con 200 ms di ritardo
  const data = fs.readFileSync(process.env.DATA_FILE, 'utf8');
  log('testo in chiaro sul server?', data.includes('offline') || data.includes('Ciao') ? 'SI (ERRORE)' : 'no');
  const queued = JSON.parse(data).queue.bob || [];
  if (!queued.length || !queued.every((it) => it.data.startsWith('2.'))) throw new Error('i messaggi in coda non sono cifrati con la chiave ibrida v2');
  log('in coda con cifratura ibrida v2: si');
  const B2 = await B.ctx.newPage();
  B2.on('pageerror', (e) => log('bob2 PAGEERROR', e.message));
  await B2.goto(BASE);
  await B2.waitForSelector('.messages >> text=Messaggio mentre sei offline', { timeout: 15000 });
  await B2.waitForSelector('.messages >> text=Ciao Bob 🙂'); // storico locale
  await A.page.waitForSelector('.msg.out:last-child .tick >> text=✓✓', { timeout: 10000 });
  log('consegnato dopo riconnessione + storico locale presente');
  await B2.waitForSelector('.chat-window .link-state.p2p', { timeout: 30000 });
  await A.page.waitForSelector('.chat-window .link-state.p2p', { timeout: 20000 });
  log('P2P ristabilito dopo riapertura');
  await A.page.screenshot({ path: OUT + '/4-chat.png' });
  await B2.setViewportSize({ width: 390, height: 800 });
  await B2.screenshot({ path: OUT + '/5-mobile.png' });
  const q = JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8')).queue;
  log('coda server dopo consegna:', JSON.stringify(q));
  await browser.close();
  log('TUTTO OK');
})().catch((e) => {
  console.error('FALLITO', e);
  process.exit(1);
});
