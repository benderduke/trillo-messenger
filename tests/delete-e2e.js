// Cancellazione di messaggi e file: per tutti (solo chi li ha scritti) o dalla propria chat;
// con l'amico in diretta, offline o senza server; nei gruppi; richieste contraffatte.
// Avvia tutto da solo (SERVER_CMD per il server Rust):  npm run test:delete
const { chromium } = require('playwright-core');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { NODE, sleep, startServer } = require('./server-lib');

const PORT = 8295;
const BASE = `http://localhost:${PORT}/`;
const DATA_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trillo-delete-')), 'server.json');
const SHOTS = process.env.SHOTS;
const log = (...a) => console.log('[delete]', ...a);
const check = (ok, what) => {
  if (!ok) throw new Error(what);
};
const chat = (name) => `.chat-window:has(.title:text-is("${name}"))`;
const BOB = chat('Bob - Conversazione');
const ALICE = chat('Alice - Conversazione');
const GROUP = chat('Gita - Gruppo');
const GONE_IN = "Messaggio eliminato da chi l'ha scritto";
const GONE_OUT = 'Hai eliminato questo messaggio';

async function openApp(U) {
  if (U.page) await U.page.close();
  U.page = await U.ctx.newPage();
  U.page.setDefaultTimeout(20000);
  U.page.on('pageerror', (e) => U.errors.push(e.message));
  await U.page.goto(BASE);
}
async function newUser(browser, name, patch) {
  const U = { ctx: await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: patch ? 'block' : 'allow' }), name, errors: [] };
  if (patch)
    await U.ctx.route('**/app.js', async (r) => {
      const res = await r.fetch();
      await r.fulfill({ response: res, body: patch(await res.text()) });
    });
  await openApp(U);
  await U.page.click('#auth .tab[data-mode=register]');
  await U.page.fill('[name=username]', name);
  await U.page.fill('[name=displayName]', name[0].toUpperCase() + name.slice(1));
  await U.page.fill('[name=password]', 'password-' + name);
  await U.page.fill('[name=password2]', 'password-' + name);
  await U.page.click('#auth-submit');
  await U.page.waitForSelector('#conn-dot.ok');
  return U;
}
async function befriend(A, X, Name) {
  await A.page.click('#btn-add');
  await A.page.waitForFunction((last) => { const v = document.querySelector('#modal:not([hidden]) .link-box')?.value; return v && v !== last; }, A.last);
  const link = (A.last = await A.page.inputValue('.link-box'));
  await A.page.click('.modal-close');
  await X.page.goto(link);
  await X.page.click('.modal-body >> text=Accetta');
  await A.page.waitForSelector(`.c-name:text-is("${Name}")`);
}
async function say(U, win, text) {
  await U.page.fill(`${win} textarea`, text);
  await U.page.press(`${win} textarea`, 'Enter');
  await U.page.waitForSelector(`${win} .msg.out:has-text("${text}")`);
}
// clic sul cestino del messaggio e scelta nella finestra
async function del(U, msg, button) {
  await U.page.hover(msg);
  await U.page.click(`${msg} .del-btn`);
  await U.page.waitForSelector('#modal:not([hidden]) .actions');
  const labels = await U.page.$$eval('#modal .actions button', (bs) => bs.map((b) => b.textContent));
  await U.page.click(`#modal .actions button:text-is("${button}")`);
  return labels.join('|');
}
const gone = (U, sel) => U.page.waitForSelector(sel, { state: 'detached' });
// tutto quello che resta nell'archivio del dispositivo, contenuto dei file compreso
const archive = (U) =>
  U.page.evaluate(async (user) => {
    const p = (r) => new Promise((ok, no) => ((r.onsuccess = () => ok(r.result)), (r.onerror = () => no(r.error))));
    const db = await p(indexedDB.open('trillo-' + user));
    const all = await p(db.transaction('messages').objectStore('messages').getAll());
    const dels = (await p(db.transaction('kv').objectStore('kv').getAllKeys())).filter((k) => String(k).startsWith('del:'));
    db.close();
    let text = '';
    for (const m of all) text += JSON.stringify(m) + (m.blob ? await m.blob.text() : '') + '\n';
    return { text, dels: dels.length };
  }, U.name);

(async () => {
  const cmd = process.env.SERVER_CMD || NODE;
  let server = await startServer(cmd, PORT, { DATA_FILE });
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  try {
    const A = await newUser(browser, 'alice');
    const B = await newUser(browser, 'bob');
    // carol usa un client modificato, che prova a cancellare per tutti i messaggi altrui
    const patch = (src) => {
      const out = src.replace("const mine = msg.dir === 'out' && ", 'const mine = ').replace("!forAll || cur.dir !== 'out' ||", '!forAll ||');
      check(out.length < src.length - 30, 'il client di carol non è stato modificato');
      return out;
    };
    const K = await newUser(browser, 'carol', patch);
    await befriend(A, B, 'Bob');
    await befriend(A, K, 'Carol');
    await A.page.click('.c-name:text-is("Bob")');
    await A.page.waitForSelector(`${BOB} .link-state.p2p`);

    // ---- in diretta, per tutti
    await say(A, BOB, 'segreto numero uno');
    const inB = `${ALICE} .msg.in:has-text("segreto numero uno")`;
    await B.page.waitForSelector(inB);
    let labels = await del(A, `${BOB} .msg.out:has-text("segreto numero uno")`, 'Elimina per tutti');
    check(labels === 'Annulla|Elimina solo per me|Elimina per tutti', 'scelte per chi ha scritto: ' + labels);
    await gone(B, inB);
    await B.page.waitForSelector(`${ALICE} .msg.in.deleted:has-text("${GONE_IN}")`);
    await A.page.waitForSelector(`${BOB} .msg.out.deleted:has-text("${GONE_OUT}")`);
    for (const U of [A, B]) check(!(await archive(U)).text.includes('segreto numero uno'), 'testo ancora nell\'archivio di ' + U.name);
    log('in diretta: sparito da entrambe le parti, anche dall\'archivio');

    // ---- chi ha ricevuto cancella solo da se'
    await say(A, BOB, 'resta ad Alice');
    await B.page.waitForSelector(`${ALICE} .msg.in:has-text("resta ad Alice")`);
    labels = await del(B, `${ALICE} .msg.in:has-text("resta ad Alice")`, 'Elimina');
    check(labels === 'Annulla|Elimina', 'scelte per chi ha ricevuto: ' + labels);
    await gone(B, `${ALICE} .msg.in:has-text("resta ad Alice")`);
    await sleep(500);
    check(await A.page.isVisible(`${BOB} .msg.out:has-text("resta ad Alice")`), 'sparito anche ad Alice');
    check(!(await archive(B)).text.includes('resta ad Alice'), 'testo ancora nell\'archivio di bob');
    log('chi riceve cancella solo dalla sua chat');

    // ---- file consegnato e file ancora da accettare
    const send = (name, text) => A.page.setInputFiles(`${BOB} .file-input`, { name, mimeType: 'text/plain', buffer: Buffer.from(text) });
    await send('contratto.txt', 'contenuto riservato');
    await B.page.click(`${ALICE} .msg.in:has-text("contratto.txt") button:text-is("Accetta")`);
    await B.page.waitForSelector(`${ALICE} .msg.in:has-text("contratto.txt") a:text("⬇ Salva")`);
    await A.page.waitForSelector(`${BOB} .msg.out:has-text("contratto.txt"):has-text("Inviato ✓")`);
    check((await archive(B)).text.includes('contenuto riservato'), 'il file doveva essere nell\'archivio di bob');
    if (SHOTS) {
      await A.page.hover(`${BOB} .msg.out:has-text("contratto.txt")`);
      await A.page.click(`${BOB} .msg.out:has-text("contratto.txt") .del-btn`);
      await A.page.screenshot({ path: `${SHOTS}/elimina-scelta.png` });
      await A.page.click('#modal .actions button:text-is("Annulla")');
    }
    await del(A, `${BOB} .msg.out:has-text("contratto.txt")`, 'Elimina per tutti');
    await gone(B, `${ALICE} .msg.in:has-text("contratto.txt")`);
    for (const U of [A, B]) check(!(await archive(U)).text.includes('contenuto riservato'), 'file ancora nell\'archivio di ' + U.name);
    await send('mai-accettato.txt', 'altro');
    await B.page.waitForSelector(`${ALICE} .msg.in:has-text("mai-accettato.txt") button:text-is("Accetta")`);
    labels = await del(A, `${BOB} .msg.out:has-text("mai-accettato.txt")`, 'Elimina per tutti');
    check(labels === 'Annulla|Elimina per tutti', 'scelte per un file in viaggio: ' + labels);
    await gone(B, `${ALICE} .msg.in:has-text("mai-accettato.txt")`);
    log('file: cancellati sia consegnati sia in attesa');

    // ---- file grande cancellato a meta' invio
    await A.page.evaluate(async (win) => {
      const input = [...document.querySelectorAll('.chat-window')].find((w) => w.querySelector('.title').textContent === win).querySelector('.file-input');
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(300 * 1024 * 1024)], 'enorme.bin'));
      input.files = dt.files;
      input.dispatchEvent(new Event('change'));
    }, 'Bob - Conversazione');
    await B.page.click(`${ALICE} .msg.in:has-text("enorme.bin") button:text-is("Accetta")`);
    await B.page.waitForSelector(`${ALICE} .msg.in:has-text("enorme.bin") progress`);
    await del(A, `${BOB} .msg.out:has-text("enorme.bin")`, 'Elimina per tutti');
    await gone(B, `${ALICE} .msg.in:has-text("enorme.bin")`);
    await sleep(1500);
    for (const U of [A, B]) check(!(await U.page.locator('text=enorme.bin').count()) && !(await archive(U)).text.includes('enorme.bin'), 'il file interrotto è ricomparso a ' + U.name);
    await say(A, BOB, 'dopo il file enorme');
    await B.page.waitForSelector(`${ALICE} .msg.in:has-text("dopo il file enorme")`);
    log('invio interrotto a metà: niente resti, la chat continua');

    // ---- amico offline: messaggio in coda cancellato prima che lo legga
    await B.page.close();
    await A.page.waitForSelector(`${BOB} .link-state:not(.p2p)`);
    await say(A, BOB, 'ripensamento');
    await A.page.waitForSelector(`${BOB} .msg.out:has-text("ripensamento") .tick:has-text("in coda")`);
    await del(A, `${BOB} .msg.out:has-text("ripensamento")`, 'Elimina per tutti');
    await say(A, BOB, 'questo invece resta');
    B.page = null;
    B.ctx.on('page', (p) => p.addInitScript(() => { window.seen = ''; new MutationObserver(() => (window.seen += document.body?.innerText || '')).observe(document, { childList: true, subtree: true }); }));
    await openApp(B);
    await B.page.waitForSelector(`${ALICE} .msg.in:has-text("questo invece resta")`);
    check(!(await B.page.evaluate(() => window.seen)).includes('ripensamento'), 'il messaggio cancellato è comparso');
    check(!(await archive(B)).text.includes('ripensamento'), 'il messaggio cancellato è nell\'archivio di bob');
    log('amico offline: al rientro non vede mai il messaggio cancellato');

    // ---- gruppo
    await A.page.click('#btn-group');
    await A.page.fill('.modal-body input[placeholder="Nome del gruppo"]', 'Gita');
    await A.page.check('.modal-body input[value=bob]');
    await A.page.check('.modal-body input[value=carol]');
    await A.page.click('.modal-body >> text=Crea gruppo');
    for (const U of [A, B, K]) await U.page.click('.c-name:text-is("Gita")');
    await B.page.waitForSelector(`${GROUP} .link-state >> text=gruppo cifrato`);
    for (const t of ['bob ci ripensa', 'bob lo conferma']) await say(B, GROUP, t);
    for (const U of [A, K]) await U.page.waitForSelector(`${GROUP} .msg.in:has-text("bob lo conferma")`);
    await del(B, `${GROUP} .msg.out:has-text("bob ci ripensa")`, 'Elimina per tutti');
    for (const U of [A, K]) {
      await gone(U, `${GROUP} .msg.in:has-text("bob ci ripensa")`);
      await U.page.waitForSelector(`${GROUP} .msg.in.deleted:has-text("Bob:")`);
    }
    // carol chiede a tutti di cancellare un messaggio di bob: gli altri la ignorano
    await del(K, `${GROUP} .msg.in:has-text("bob lo conferma")`, 'Elimina per tutti');
    await say(K, GROUP, 'ci ho provato');
    for (const U of [A, B]) {
      await U.page.waitForSelector(`${GROUP} .msg.in:has-text("ci ho provato")`);
      check(await U.page.isVisible(`${GROUP} .msg:has-text("bob lo conferma")`), 'cancellazione contraffatta accettata da ' + U.name);
    }
    log('gruppo: cancellato per tutti dall\'autore, richiesta contraffatta ignorata');

    // ---- senza server: la cancellazione parte al ritorno, anche se nel frattempo l'app e' stata chiusa
    await B.page.close();
    B.page = null;
    await A.page.click('.c-name:text-is("Bob")');
    await A.page.waitForSelector(`${BOB} .link-state:not(.p2p)`);
    await server.stop();
    await A.page.waitForSelector('#conn-dot.bad');
    await del(A, `${BOB} .msg.out:has-text("questo invece resta")`, 'Elimina per tutti');
    await A.page.waitForSelector(`${BOB} .msg.out.deleted:has-text("quando torna il server")`);
    check((await archive(A)).dels === 1, 'cancellazione non conservata');
    if (SHOTS) await A.page.screenshot({ path: `${SHOTS}/elimina-senza-server.png` });
    server = await startServer(cmd, PORT, { DATA_FILE });
    await openApp(A);
    await A.page.waitForSelector('#conn-dot.ok');
    await A.page.click('.c-name:text-is("Bob")');
    await A.page.waitForSelector(`${BOB} .msg.out.deleted >> nth=0`);
    await gone(A, `${BOB} .msg.out.deleted:has-text("quando torna il server")`);
    await openApp(B);
    await B.page.click('.c-name:text-is("Alice")');
    await B.page.waitForSelector(`${ALICE} .msg.in:has-text("dopo il file enorme")`);
    await gone(B, `${ALICE} .msg.in:has-text("questo invece resta")`);
    check((await archive(A)).dels === 0, 'cancellazione confermata ma ancora in attesa');
    log('senza server: conservata, spedita al ritorno e applicata');

    for (const U of [A, B, K]) check(!U.errors.length, `errori nella pagina di ${U.name}: ${U.errors}`);
    log('TUTTO OK');
  } catch (e) {
    let n = 0;
    if (SHOTS) for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${SHOTS}/errore-${n++}.png` }).catch(() => {});
    throw e;
  } finally {
    await browser.close();
    await server.stop();
  }
  process.exit(0);
})().catch((e) => {
  console.error('FALLITO', e);
  process.exit(1);
});
