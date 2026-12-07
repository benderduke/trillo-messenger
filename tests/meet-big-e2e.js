// Test riunione grande, tutta nel browser dell'host: host + 7 ospiti.
// L'host inoltra l'audio di tutti e il video solo di chi ha parlato per ultimo.
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const BASE = process.env.BASE || 'http://localhost:8090';
const OUT = process.env.SHOTS || path.join(__dirname, 'shots');
const GUESTS = Number(process.env.GUESTS) || 7; // 8 persone: oltre le 6 scatta l'inoltro dei soli video di chi parla
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log('[big]', ...a);
const watch = (p, name) => p.on('pageerror', (e) => log(name, 'PAGEERROR', e.message));

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone', 'camera'] });
  const page = await ctx.newPage();
  await page.goto(BASE);
  await page.click('#auth .tab[data-mode=register]');
  await page.fill('[name=username]', 'host');
  await page.fill('[name=displayName]', 'Host');
  await page.fill('[name=password]', 'password-host');
  await page.fill('[name=password2]', 'password-host');
  await page.click('#auth-submit');
  await page.waitForSelector('#conn-dot.ok');
  await page.click('#btn-meet');
  const [host] = await Promise.all([ctx.waitForEvent('page'), page.click('.modal-body >> text=Crea riunione')]);
  watch(host, 'host');
  const url = await page.inputValue('.link-box');
  await host.waitForSelector('#join-btn:not([disabled])');
  await host.click('#join-btn');
  await host.waitForSelector('#room:not([hidden])');
  await host.click('[data-tab=people]');
  await host.check('#auto-admit');
  log('host dentro');

  const guests = [];
  for (let i = 1; i <= GUESTS; i++) {
    const c = await browser.newContext({ viewport: { width: 1000, height: 700 }, permissions: ['microphone', 'camera'] });
    const p = await c.newPage();
    watch(p, 'g' + i);
    await p.goto(url);
    await p.waitForSelector('#join-btn:not([disabled])');
    await p.fill('#join-name', 'Ospite ' + i);
    await p.click('#join-btn');
    await p.waitForSelector('#room:not([hidden])', { timeout: 60000 }).catch(async (e) => { log('ospite', i, await p.evaluate(() => document.body.innerText.slice(0, 200))); throw e; });
    guests.push(p);
  }
  const total = GUESTS + 1;
  log(`${total} persone dentro`);
  await host.waitForFunction((n) => document.querySelectorAll('#people-list .person').length === n, total, { timeout: 20000 });

  // tutti vedono i video degli altri (fino al limite dei riquadri visibili)
  const playing = (p, n) =>
    p.waitForFunction((n) => [...document.querySelectorAll('#grid .tile:not(.overflow) video')].filter((v) => v.videoWidth > 0).length >= n, n, { timeout: 60000 });
  const stat = (p) => p.$$eval('#grid .tile', (ts) => ts.map((t) => t.querySelector('.label').textContent + '=' + t.querySelector('video').videoWidth).join(', '));
  const want = 5; // se stesso + host + almeno 3 inoltrati
  try {
    await Promise.all([playing(host, want), ...guests.map((g) => playing(g, want))]);
  } catch (e) {
    log('host:', await stat(host));
    for (const g of guests) log('ospite:', await stat(g));
    throw e;
  }
  log(`tutti vedono almeno ${want} video`);
  const roster = await guests[0].evaluate(() => window.__roster());
  const forwarded = roster.filter((p) => p.fw).length;
  log('video inoltrati dall\'host:', forwarded, 'su', roster.length - 1, 'ospiti');
  if (forwarded !== 4) throw new Error('attesi 4 video inoltrati');
  const avatars = await guests[0].$$eval('#grid .tile.novideo', (t) => t.length);
  log('riquadri con avatar (video non inoltrato) per un ospite:', avatars);
  await guests[0].waitForSelector('#grid .tile.speaking', { state: 'attached', timeout: 15000 });
  log('chi parla è evidenziato');

  // gli ospiti ricevono via server cifrato chat e mani alzate
  await guests[0].click('[data-tab=chat]');
  await guests[0].fill('#meet-composer textarea', 'Ciao a tutti!');
  await guests[0].keyboard.press('Enter');
  await guests[GUESTS - 1].waitForSelector('#meet-messages >> text=Ciao a tutti!', { state: 'attached', timeout: 10000 });
  await guests[2].click('#c-hand');
  await host.waitForSelector('#hands-list >> text=Ospite 3', { state: 'attached', timeout: 10000 });
  log('chat e alzata di mano ok');

  // lavagna e schermo condiviso passano anche nella riunione grande
  await guests[4].click('#c-board');
  const box = await guests[4].locator('#wb-canvas').boundingBox();
  await guests[4].mouse.move(box.x + 40, box.y + 40);
  await guests[4].mouse.down();
  for (let i = 1; i <= 10; i++) await guests[4].mouse.move(box.x + 40 + i * 20, box.y + 40 + i * 10);
  await guests[4].mouse.up();
  await guests[5].waitForSelector('#board-dot:not([hidden])', { timeout: 10000 });
  await guests[4].click('#wb-close');
  await guests[0].click('#c-screen');
  await guests[6].waitForSelector('#focus > .tile', { timeout: 15000 });
  await guests[6].waitForFunction(() => document.querySelector('#focus > .tile video').videoWidth > 0, null, { timeout: 15000 });
  await guests[6].waitForFunction(() => document.querySelector('#focus > .tile video').videoWidth >= 640, null, { timeout: 20000 }).catch(() => {});
  const w = await guests[6].$eval('#focus > .tile video', (v) => v.videoWidth);
  log('lavagna ok; schermo condiviso in evidenza, largo', w, 'px');
  await host.waitForTimeout(1500);
  await guests[6].screenshot({ path: OUT + '/meet-big-screen.png' });
  await guests[0].click('#c-screen');

  await host.waitForTimeout(1000);
  await host.screenshot({ path: OUT + '/meet-big-host.png' });
  await guests[0].screenshot({ path: OUT + '/meet-big-guest.png' });

  // un ospite esce: gli altri lo perdono
  await guests[3].click('#c-leave');
  await guests[0].waitForFunction((n) => document.querySelectorAll('#people-list .person').length === n, total - 1, { timeout: 15000 });
  log('uscita gestita');

  await browser.close();
  log('TUTTO OK');
})().catch((e) => {
  console.error('FALLITO', e);
  process.exit(1);
});
