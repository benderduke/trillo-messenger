// Migrazione alla crittografia post-quantistica: due account "vecchi" (creati
// prima di ML-KEM) diventano amici, si scrivono in modo classico, poi si
// aggiornano uno alla volta rientrando con la password.
// Uso: server su :8090 con DATA_FILE, poi DATA_FILE=... node tests/pq-e2e.js
const { chromium } = require('playwright-core');
const fs = require('fs');
const BASE = process.env.BASE || 'http://localhost:8090';
const log = (...a) => console.log('[pq-e2e]', ...a);
// il server salva su disco con 200 ms di ritardo
const db = () => JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8'));
const dbSoon = () => new Promise((r) => setTimeout(() => r(db()), 600));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function legacyUser(browser, name) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => log(name, 'PAGEERROR', e.message));
  page.on('console', (m) => m.type() === 'error' && log(name, 'console', m.text()));
  await page.goto(BASE);
  // Registrazione col formato della v0.2: niente chiave ML-KEM, contenitore = solo JWK.
  await page.evaluate(async ([name, pw]) => {
    const C = await import('/crypto.js');
    const id = await C.generateIdentity();
    const authSalt = C.b64.enc(C.randomBytes(16));
    const body = {
      username: name,
      displayName: name,
      authSalt,
      authKey: await C.deriveAuthKey(pw, authSalt),
      publicKey: await C.exportPublic(id.publicKey),
      encPrivateKey: await C.wrapPrivateKey(id.privateKey, pw),
    };
    const r = await fetch('/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error('registrazione legacy fallita');
  }, [name, 'password-' + name]);
  return { ctx, page, name };
}

async function login(u, { blockUpgrade = false } = {}) {
  if (blockUpgrade) await u.page.route('**/api/pq-upgrade', (r) => r.fulfill({ status: 404, body: '{"error":"Non trovato"}' }));
  else await u.page.unroute('**/api/pq-upgrade');
  await u.page.goto(BASE);
  await u.page.waitForSelector('#auth:not([hidden])');
  await u.page.fill('[name=username]', u.name);
  await u.page.fill('[name=password]', 'password-' + u.name);
  await u.page.click('#auth-submit');
  await u.page.waitForSelector('#conn-dot.ok', { timeout: 10000 }).catch(async (e) => {
    await u.page.screenshot({ path: '/tmp/fail.png' });
    log(u.name, 'errore login:', await u.page.textContent('#auth-error'), await u.page.isVisible('#main'));
    throw e;
  });
}

async function logout(u) {
  await u.page.click('#btn-menu');
  await u.page.click('.modal-body button:text-is("Esci")');
  await u.page.waitForSelector('#auth:not([hidden])', { timeout: 10000 }).catch(async (e) => {
    await u.page.screenshot({ path: '/tmp/fail.png' });
    throw e;
  });
}

async function say(from, to, text) {
  await from.page.click(`.contact >> text=${to.name}`);
  await from.page.fill('.chat-window textarea', text);
  await from.page.keyboard.press('Enter');
  await to.page.click(`.contact >> text=${from.name}`);
  await to.page.waitForSelector(`.messages >> text=${text}`, { timeout: 20000 });
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const C = await legacyUser(browser, 'carol');
  const D = await legacyUser(browser, 'dave');
  await login(C, { blockUpgrade: true });
  await login(D, { blockUpgrade: true });
  const d0 = await dbSoon();
  if (d0.users.carol.pqPublicKey || d0.users.dave.pqPublicKey) throw new Error('non dovrebbero avere chiavi PQ');
  log('due account legacy connessi');

  await C.page.click('#btn-add');
  const link = await C.page.inputValue('.link-box');
  await C.page.click('.modal-close');
  await D.page.goto(link);
  await D.page.click('.modal-body >> text=Accetta');
  await C.page.waitForSelector('.contact >> text=dave');
  await say(C, D, 'messaggio classico');
  if (await D.page.$('.chat-window .link-state >> text=🛡️ PQ')) throw new Error('PQ attivo troppo presto');
  log('amici, messaggio classico (v1) consegnato');

  // carol si aggiorna, dave no: deve continuare a funzionare in modo classico
  await logout(C);
  await login(C);
  if (!(await dbSoon()).users.carol.pqPublicKey) throw new Error('carol non aggiornata');
  await say(D, C, 'dave usa ancora la vecchia chiave');
  await say(C, D, 'carol aggiornata risponde');
  if (await C.page.$('.chat-window .link-state >> text=🛡️ PQ')) throw new Error('PQ senza dave');
  log('carol aggiornata, dave no: conversazione classica ok');

  // anche dave si aggiorna: la conversazione diventa ibrida
  await logout(D);
  await login(D);
  await D.page.click('.contact >> text=carol');
  await D.page.waitForSelector('.chat-window .link-state >> text=🛡️ PQ', { timeout: 15000 });
  await C.page.waitForSelector('.chat-window .link-state >> text=🛡️ PQ', { timeout: 15000 });
  const cts = Object.keys((await dbSoon()).pqCts).sort().join(',');
  if (cts !== 'carol>dave,dave>carol') throw new Error('scambi PQ attesi sul server, trovati: ' + cts);
  log('entrambi aggiornati: cifratura ibrida attiva');
  await D.page.waitForSelector('.messages >> text=messaggio classico'); // storico conservato
  await say(D, C, 'ora siamo post-quantistici');
  await say(C, D, 'confermo');

  // messaggio in coda con dave offline: deve essere v2
  await D.page.close();
  await sleep(1500);
  await C.page.fill('.chat-window textarea', 'in coda ibrido');
  await C.page.keyboard.press('Enter');
  await C.page.waitForSelector('.msg.out .tick >> text=in coda', { timeout: 15000 });
  const q = (await dbSoon()).queue.dave || [];
  if (!q.length || !q.every((it) => it.data.startsWith('2.'))) throw new Error('coda non v2: ' + JSON.stringify(q).slice(0, 200));
  const D2 = { page: await D.ctx.newPage(), name: 'dave' };
  await D2.page.goto(BASE);
  await D2.page.click('.contact >> text=carol');
  await D2.page.waitForSelector('.messages >> text=in coda ibrido', { timeout: 15000 });
  log('messaggio in coda v2 consegnato dopo riapertura');

  // secondo dispositivo di carol (nuovo browser): stessa chiave ibrida senza nuovi scambi
  const C2 = { ctx: await browser.newContext(), name: 'carol' };
  C2.page = await C2.ctx.newPage();
  await login(C2);
  await C2.page.click('.contact >> text=dave');
  await C2.page.waitForSelector('.chat-window .link-state >> text=🛡️ PQ', { timeout: 15000 });
  log('secondo dispositivo di carol: PQ attivo');

  await browser.close();
  log('TUTTO OK');
})().catch((e) => {
  console.error('FALLITO', e);
  process.exit(1);
});
