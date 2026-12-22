// Chat di gruppo cifrate end-to-end, reazioni e ricerca locale.
// alice crea un gruppo con bob e carol (che NON sono amici tra loro), messaggi in
// diretta e in coda, file, reazioni, cambio membri con nuova chiave, uscita con
// rekey automatico, secondo dispositivo, ricerca nello storico locale.
// Uso: server su :8090 con DATA_FILE, poi DATA_FILE=... node tests/group-e2e.js
const { chromium } = require('playwright-core');
const fs = require('fs');
const BASE = process.env.BASE || 'http://localhost:8090';
const log = (...a) => console.log('[group-e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dbSoon = () => sleep(600).then(() => JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8')));
const chat = (title) => `.chat-window:has(.title:text-is("${title}"))`;
const GROUP = 'Gita in montagna';

async function newUser(browser, name, { register = true } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.on('console', (m) => m.type() === 'error' && log(name, 'console', m.text()));
  page.on('pageerror', (e) => log(name, 'PAGEERROR', e.message));
  await page.goto(BASE);
  if (register) await page.click('#auth .tab[data-mode=register]');
  await page.fill('[name=username]', name);
  if (register) await page.fill('[name=displayName]', name[0].toUpperCase() + name.slice(1));
  await page.fill('[name=password]', 'password-' + name);
  if (register) await page.fill('[name=password2]', 'password-' + name);
  await page.click('#auth-submit');
  await page.waitForSelector('#conn-dot.ok');
  return { ctx, page, name, Name: name[0].toUpperCase() + name.slice(1) };
}

async function befriend(A, X) {
  const old = await A.page.$eval('.modal-body', (b) => b.querySelector('.link-box')?.value || '');
  await A.page.click('#btn-add');
  await A.page.waitForFunction((old) => { const v = document.querySelector('#modal:not([hidden]) .link-box')?.value; return v && v !== old; }, old);
  const link = await A.page.inputValue('.link-box');
  await A.page.click('.modal-close');
  await X.page.goto(link);
  await X.page.click(".modal-body >> text=Accetta", { timeout: 10000 }).catch(async (e) => { await X.page.screenshot({ path: "/tmp/fail.png" }); log(X.name, await X.page.textContent("#modal")); throw e; });
  await X.page.waitForSelector(`.contact >> text=${A.Name}`);
  await A.page.waitForSelector(`.contact >> text=${X.Name}`);
  await X.page.click(`${chat(A.Name + ' - Conversazione')} .close`);
}

async function say(U, text) {
  await U.page.click(`.contact >> text=${GROUP}`);
  await U.page.fill(`${chat(GROUP + ' - Gruppo')} textarea`, text);
  await U.page.keyboard.press('Enter');
  await U.page.waitForSelector(`${chat(GROUP + ' - Gruppo')} .msg.out:has-text("${text}") .tick:text-is("✓")`, { timeout: 10000 });
}

async function sees(U, text, from) {
  await U.page.click(`.contact >> text=${GROUP}`);
  await U.page.waitForSelector(`${chat(GROUP + ' - Gruppo')} .msg.in:has-text("${from} dice:"):has-text("${text}")`, { timeout: 15000 });
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const A = await newUser(browser, 'alice');
  const B = await newUser(browser, 'bob');
  let Cc = await newUser(browser, 'carol');
  const D = await newUser(browser, 'dave');
  for (const X of [B, Cc, D]) await befriend(A, X);
  log('alice è amica di bob, carol e dave (che non sono amici tra loro)');

  // --- creazione
  await A.page.click('#btn-group');
  await A.page.fill('.modal-body input[placeholder="Nome del gruppo"]', GROUP);
  await A.page.check('.modal-body input[value=bob]');
  await A.page.check('.modal-body input[value=carol]');
  await A.page.click('.modal-body >> text=Crea gruppo');
  await A.page.waitForSelector(chat(GROUP + ' - Gruppo'));
  for (const U of [B, Cc]) await U.page.waitForSelector(`.contact >> text=${GROUP}`, { timeout: 15000 });
  await B.page.click(`.contact >> text=${GROUP}`);
  await B.page.waitForSelector(`${chat(GROUP + ' - Gruppo')} .link-state >> text=🛡️ PQ`, { timeout: 15000 });
  log('gruppo creato, chiave arrivata a tutti con cifratura ibrida');

  // --- messaggi tra non amici
  await say(B, 'Ciao a tutti, partenza alle otto');
  await sees(Cc, 'partenza alle otto', 'Bob');
  await sees(A, 'partenza alle otto', 'Bob');
  await say(Cc, 'Perché così presto?');
  await sees(B, 'così presto', 'Carol');
  log('bob e carol si scrivono nel gruppo senza essere amici');

  // --- in coda per chi è offline
  await Cc.page.close();
  await sleep(800);
  await say(B, 'messaggio in coda per Carol');
  let data = await dbSoon();
  const raw = JSON.stringify(data);
  for (const secret of [GROUP, 'partenza', 'in coda per Carol', 'presto']) if (raw.includes(secret)) throw new Error('testo in chiaro sul server: ' + secret);
  if (!(data.queue.carol || []).some((it) => it.gid && /^g1\./.test(it.data))) throw new Error('niente in coda cifrato per carol');
  Cc = { ...Cc, page: await Cc.ctx.newPage() };
  await Cc.page.goto(BASE);
  await sees(Cc, 'in coda per Carol', 'Bob');
  log('messaggio in coda consegnato; sul server nessun testo in chiaro (nemmeno il nome del gruppo)');

  // --- reazioni
  const target = `${chat(GROUP + ' - Gruppo')} .msg.in:has-text("partenza alle otto")`;
  await A.page.click(`.contact >> text=${GROUP}`);
  await A.page.hover(target);
  await A.page.click(`${target} .react-btn`);
  await A.page.click('.react-picker >> text=👍');
  await B.page.waitForSelector(`${chat(GROUP + ' - Gruppo')} .msg.out:has-text("partenza alle otto") .reaction:text("👍 1")`, { timeout: 10000 });
  await Cc.page.waitForSelector(`${target} .reaction:text("👍 1")`, { timeout: 10000 });
  log('reazione 👍 arrivata a tutti');

  // --- file piccolo nel gruppo
  await B.page.setInputFiles(`${chat(GROUP + ' - Gruppo')} .file-input`, { name: 'itinerario-sentiero.txt', mimeType: 'text/plain', buffer: Buffer.from('rifugio alle 12') });
  await Cc.page.waitForSelector(`${chat(GROUP + ' - Gruppo')} .msg.in >> text=itinerario-sentiero.txt`, { timeout: 15000 });
  await Cc.page.waitForSelector(`${chat(GROUP + ' - Gruppo')} .msg.in a:text("⬇ Salva")`);
  log('file nel gruppo consegnato');

  // --- cambio membri: entra dave, esce carol -> nuova chiave
  await A.page.click(`${chat(GROUP + ' - Gruppo')} [data-act=info]`);
  await A.page.click('.modal-body button:text-is("Modifica")');
  await A.page.uncheck('.modal-body input[value=carol]');
  await A.page.check('.modal-body input[value=dave]');
  await A.page.click('.modal-body button:text-is("Salva")');
  await D.page.waitForSelector(`.contact >> text=${GROUP}`, { timeout: 15000 });
  await Cc.page.waitForSelector(`.contact >> text=${GROUP}`, { state: 'detached', timeout: 15000 });
  data = await dbSoon();
  if (data.groups[Object.keys(data.groups)[0]].epoch !== 2) throw new Error('epoca attesa 2');
  await say(B, 'dopo la modifica');
  await sees(D, 'dopo la modifica', 'Bob');
  data = await dbSoon();
  if ((data.queue.carol || []).length) throw new Error('carol riceve ancora messaggi');
  log('dave entra, carol esce: chiave nuova (epoca 2), carol non riceve più nulla');

  // --- dave esce: alice genera da sola una chiave nuova
  await D.page.click(`${chat(GROUP + ' - Gruppo')} [data-act=info]`);
  await D.page.click('.modal-body button:text-is("Esci dal gruppo")');
  await D.page.click('.modal-body button:text-is("Conferma")');
  await D.page.waitForSelector(`.contact >> text=${GROUP}`, { state: 'detached', timeout: 15000 });
  for (let i = 0; i < 20 && (await dbSoon()).groups[Object.keys(data.groups)[0]].epoch !== 3; i++);
  data = await dbSoon();
  const g = Object.values(data.groups)[0];
  if (g.epoch !== 3 || g.rekey || g.members.sort().join() !== 'alice,bob') throw new Error('rekey dopo l\'uscita non avvenuto: ' + JSON.stringify(g).slice(0, 200));
  await say(B, 'siamo rimasti in due');
  await sees(A, 'rimasti in due', 'Bob');
  log('dave esce, alice cambia chiave da sola (epoca 3)');

  // --- ricerca locale
  await Cc.page.keyboard.press('Control+k');
  await Cc.page.fill('.search-input', 'perche presto');
  await Cc.page.waitForSelector('.search-hit:has-text("Perché così presto?")');
  if ((await Cc.page.textContent('.search-hit mark')) !== 'Perché') throw new Error('evidenziazione errata');
  await Cc.page.fill('.search-input', 'sentiero');
  await Cc.page.selectOption('.search-filters select >> nth=0', 'file');
  await Cc.page.waitForSelector('.search-hit:has-text("itinerario-sentiero.txt")');
  log('ricerca senza accenti e filtro file ok (anche per un gruppo da cui si è usciti)');

  await B.page.keyboard.press('Control+k');
  await B.page.fill('.search-input', 'otto partenza');
  await B.page.click('.search-hit:has-text("partenza alle otto")');
  await B.page.waitForSelector(`${chat(GROUP + ' - Gruppo')} .msg.hit:has-text("partenza alle otto")`);
  await B.page.screenshot({ path: '/tmp/group-search.png' });
  log('clic sul risultato: la chat si apre sul messaggio');

  // ricerca in una chat a due e reazione in chat a due
  await A.page.click('.contact:has(.c-name:text-is("Bob"))');
  await A.page.fill(`${chat('Bob - Conversazione')} textarea`, 'il numero del rifugio è 0342 123456');
  await A.page.keyboard.press('Enter');
  await B.page.click('.contact:has(.c-name:text-is("Alice"))');
  const t2 = `${chat('Alice - Conversazione')} .msg.in:has-text("rifugio")`;
  await B.page.waitForSelector(t2, { timeout: 15000 });
  await B.page.hover(t2);
  await B.page.click(`${t2} .react-btn`);
  await B.page.click('.react-picker >> text=❤️');
  await A.page.waitForSelector(`${chat('Bob - Conversazione')} .msg.out:has-text("rifugio") .reaction:text("❤️ 1")`, { timeout: 10000 });
  await B.page.click(`${chat('Alice - Conversazione')} [data-act=search]`);
  await B.page.fill('.search-input', 'rifugio');
  await B.page.waitForSelector('.search-hit:has-text("0342")');
  if ((await B.page.$$('.search-hit')).length !== 1) throw new Error('il filtro per conversazione non funziona');
  await B.page.screenshot({ path: '/tmp/search-chat.png' });
  log('reazione e ricerca nella chat a due ok');

  await A.page.screenshot({ path: '/tmp/group-alice.png' });

  // per ultimo: due dispositivi dello stesso utente si contendono il canale P2P
  // con gli amici (limite noto delle chat a due, non dei gruppi)
  // --- secondo dispositivo di bob: trova gruppo e chiave sul server
  const B2 = await newUser(browser, 'bob', { register: false });
  await B2.page.waitForSelector(`.contact >> text=${GROUP}`, { timeout: 15000 });
  await say(A, 'ciao bob sul telefono');
  await sees(B2, 'ciao bob sul telefono', 'Alice');
  await B2.ctx.close();
  log('secondo dispositivo di bob riceve i messaggi del gruppo');

  await browser.close();
  log('TUTTO OK');
})().catch((e) => {
  console.error('FALLITO', e);
  process.exit(1);
});
