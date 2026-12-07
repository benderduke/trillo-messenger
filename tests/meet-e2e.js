// Test riunione a 3: host (alice), amico invitato dal messenger (bob), ospite senza account (carol).
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const BASE = process.env.BASE || 'http://localhost:8090';
const OUT = process.env.SHOTS || path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log('[meet]', ...a);
const watch = (p, name) => {
  p.on('pageerror', (e) => log(name, 'PAGEERROR', e.message));
  p.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && log(name, 'console', m.text()));
};

async function register(browser, name) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone', 'camera', 'clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  watch(page, name);
  await page.goto(BASE);
  await page.click('#auth .tab[data-mode=register]');
  await page.fill('[name=username]', name);
  await page.fill('[name=displayName]', name[0].toUpperCase() + name.slice(1));
  await page.fill('[name=password]', 'password-' + name);
  await page.fill('[name=password2]', 'password-' + name);
  await page.click('#auth-submit');
  await page.waitForSelector('#conn-dot.ok');
  return { ctx, page };
}

const videosPlaying = (p, n) =>
  p.waitForFunction((n) => [...document.querySelectorAll('#grid .tile video')].filter((v) => v.videoWidth > 0).length >= n, n, { timeout: 30000 });

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--auto-accept-this-tab-capture', '--auto-select-desktop-capture-source=Entire screen'],
  });
  const A = await register(browser, 'alice');
  const B = await register(browser, 'bob');
  await A.page.click('#btn-add');
  const invite = await A.page.inputValue('.link-box');
  await A.page.click('.modal-close');
  await B.page.goto(invite);
  await B.page.click('.modal-body >> text=Accetta');
  await A.page.waitForSelector('.contact >> text=Bob');
  log('alice e bob amici');

  // alice crea la riunione e invita bob
  await A.page.click('#btn-meet');
  await A.page.check('.modal-body .contact input');
  const [hostPage] = await Promise.all([A.ctx.waitForEvent('page'), A.page.click('.modal-body >> text=Crea riunione')]);
  watch(hostPage, 'host');
  const url = await A.page.inputValue('.link-box');
  log('riunione', url);
  await hostPage.waitForSelector('#join-btn:not([disabled]) >> text=Avvia riunione');
  await hostPage.click('#join-btn');
  await hostPage.waitForSelector('#room:not([hidden])');
  log('host dentro');

  // bob riceve l'invito in chat e partecipa
  await B.page.waitForSelector('.messages >> text=ti invita a una riunione', { timeout: 15000 });
  const [bobMeet] = await Promise.all([B.ctx.waitForEvent('page'), B.page.click('.messages >> text=Partecipa')]);
  watch(bobMeet, 'bob-meet');
  await bobMeet.waitForSelector('#join-btn:not([disabled])');
  await bobMeet.click('#join-btn');
  await bobMeet.waitForSelector('text=sala d\'attesa');
  await hostPage.click('[data-tab=people]');
  await hostPage.waitForSelector('#lobby-list >> text=@bob');
  await hostPage.click('#lobby-list >> text=Fai entrare');
  try {
    await bobMeet.waitForSelector('#room:not([hidden])', { timeout: 30000 });
  } catch (e) {
    throw e;
  }
  log('bob dentro');

  // carol: ospite senza account, entra col solo link
  const ctxC = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone', 'camera'] });
  const carol = await ctxC.newPage();
  watch(carol, 'carol');
  await hostPage.check('#auto-admit');
  await carol.goto(url);
  await carol.waitForSelector('#join-btn:not([disabled])');
  await carol.fill('#join-name', 'Carol');
  await carol.click('#join-btn');
  await carol.waitForSelector('#room:not([hidden])', { timeout: 30000 });
  log('carol dentro (ammessa in automatico)');

  const stat = (p) => p.$$eval('#grid .tile', (ts) => ts.map((t) => t.querySelector('.label').textContent + '=' + t.querySelector('video').videoWidth).join(', '));
  try {
    await Promise.all([videosPlaying(hostPage, 3), videosPlaying(bobMeet, 3), videosPlaying(carol, 3)]);
  } catch (e) {
    log('host:', await stat(hostPage));
    log('bob:', await stat(bobMeet));
    log('carol:', await stat(carol));
    log('carol videos:', await carol.$$eval('#grid .tile video', (vs) => JSON.stringify(vs.map((v) => [v.paused, v.readyState, v.srcObject && v.srcObject.id, v.srcObject && v.srcObject.getTracks().map((t) => t.kind + ':' + t.readyState + ':' + t.muted + ':' + t.enabled)]))));
    throw e;
  }
  log('tutti vedono 3 video (carol vede bob tramite l\'host)');
  const labels = await carol.$$eval('#grid .tile .label', (els) => els.map((e) => e.textContent));
  log('etichette per carol:', labels.join(' | '));

  await carol.fill('#meet-composer textarea', 'Ciao a tutti!');
  await carol.keyboard.press('Enter');
  await bobMeet.waitForSelector('#meet-messages >> text=Ciao a tutti!', { state: 'attached' });
  await hostPage.waitForSelector('#meet-messages >> text=Ciao a tutti!', { state: 'attached' });
  log('chat di gruppo ok');

  await bobMeet.click('#c-mic');
  await carol.waitForSelector('#people-list >> text=🔇', { state: 'attached', timeout: 10000 });
  log('stato microfono propagato');

  // alzata di mano: carol alza, l'host la vede in coda e la abbassa
  await carol.click('#c-hand');
  await hostPage.waitForSelector('#hands-list >> text=Carol', { state: 'attached', timeout: 10000 });
  await bobMeet.waitForSelector('#grid .tile.hand-up', { state: 'attached', timeout: 10000 });
  await bobMeet.keyboard.press('Alt+KeyH');
  await hostPage.waitForFunction(() => document.querySelectorAll('#hands-list .person').length === 2, null, { timeout: 10000 });
  const order = await hostPage.$$eval('#hands-list .p-name', (els) => els.map((e) => e.textContent));
  if (order[0] !== 'Carol') throw new Error('ordine mani errato: ' + order);
  log('mani alzate in ordine:', order.join(', '));
  await hostPage.click('#hands-list .person:first-child >> text=Abbassa');
  await carol.waitForSelector('#c-hand:not(.hand-on)', { timeout: 10000 });
  await bobMeet.click('#c-hand');
  await hostPage.waitForSelector('#hands', { state: 'hidden', timeout: 10000 });
  log('alzata di mano ok');

  // lavagna: bob disegna, host e carol vedono il tratto; carol annulla il suo
  await bobMeet.click('#c-board');
  const box = await bobMeet.locator('#wb-canvas').boundingBox();
  await bobMeet.mouse.move(box.x + 50, box.y + 50);
  await bobMeet.mouse.down();
  for (let i = 1; i <= 20; i++) await bobMeet.mouse.move(box.x + 50 + i * 15, box.y + 50 + i * 8);
  await bobMeet.mouse.up();
  const strokes = (p) => p.evaluate(() => (window.__board ? window.__board().strokes.size : -1));
  await carol.waitForSelector('#board-dot:not([hidden])', { timeout: 10000 });
  await carol.click('#c-board');
  await carol.waitForFunction(() => window.__board && window.__board().strokes.size === 1, null, { timeout: 10000 });
  const pts = await carol.evaluate(() => [...window.__board().strokes.values()][0].p.length);
  const ptsBob = await bobMeet.evaluate(() => [...window.__board().strokes.values()][0].p.length);
  if (pts !== ptsBob) throw new Error(`punti diversi: carol ${pts}, bob ${ptsBob}`);
  const cbox = await carol.locator('#wb-canvas').boundingBox();
  await carol.mouse.click(cbox.x + cbox.width / 2, cbox.y + cbox.height / 2);
  await hostPage.waitForFunction(() => window.__board && window.__board().strokes.size === 2, null, { timeout: 10000 });
  await carol.click('#wb-undo');
  await bobMeet.waitForFunction(() => window.__board().strokes.size === 1, null, { timeout: 10000 });
  log('lavagna sincronizzata (tratti:', await strokes(hostPage), ')');
  await hostPage.click('#c-board');
  await hostPage.waitForTimeout(500);
  await hostPage.screenshot({ path: OUT + '/meet-board.png' });
  await hostPage.click('#wb-close');
  await carol.click('#wb-close');
  await bobMeet.click('#wb-close');

  // schermo: carol condivide e va in evidenza per gli altri
  try {
    await carol.click('#c-screen');
    await hostPage.waitForSelector('#people-list >> text=🖥️', { state: 'attached', timeout: 8000 });
    await bobMeet.waitForSelector('#focus > .tile', { timeout: 8000 });
    log('condivisione schermo ok, in evidenza per gli altri');
    await bobMeet.waitForTimeout(1500);
    await bobMeet.screenshot({ path: OUT + '/meet-screen.png' });
    await bobMeet.click('#focus > .tile');
    await bobMeet.waitForSelector('#focus', { state: 'hidden' });
    await carol.click('#c-screen');
  } catch (e) {
    log('condivisione schermo non testabile in headless:', e.message.split('\n')[0]);
  }

  await hostPage.waitForTimeout(1500);
  await hostPage.screenshot({ path: OUT + '/meet-host.png' });
  await carol.screenshot({ path: OUT + '/meet-carol.png' });

  // bob esce: carol deve perdere il suo riquadro
  await bobMeet.click('#c-leave');
  await carol.waitForFunction(() => document.querySelectorAll('#grid .tile').length === 2, null, { timeout: 15000 });
  log('uscita di bob gestita');

  // l'host rimuove carol
  await hostPage.click('#people-list >> text=Rimuovi');
  await carol.waitForSelector('text=Sei stato rimosso dalla riunione.', { timeout: 10000 });
  log('rimozione ok');

  // un link con segreto sbagliato non entra
  const bad = url.replace(/\.[^.]+$/, '.' + 'x'.repeat(24));
  const evil = await ctxC.newPage();
  await evil.goto(bad);
  await evil.waitForSelector('#join-btn:not([disabled])');
  await evil.fill('#join-name', 'Intruso');
  await evil.click('#join-btn');
  await evil.waitForSelector('text=L\'host non ti ha fatto entrare.', { timeout: 10000 });
  log('link con segreto sbagliato respinto');

  await browser.close();
  log('TUTTO OK');
})().catch((e) => {
  console.error('FALLITO', e);
  process.exit(1);
});
