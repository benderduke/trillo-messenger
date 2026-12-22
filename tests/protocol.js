// Protocollo tra client e server: stesso scenario, stesse risposte del server Node.
//   npm run test:protocol              confronta il server Rust con tests/protocol.golden.json
//   SERVER_CMD="node server.js" ...    prova un altro server
//   ... node tests/protocol.js --write rigenera il riferimento
// Il riferimento viene dal server.js di questo ramo unito a quello della PR 4
// (post-quantistica e gruppi), che il server Rust supporta gia'.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');
const ece = require('http_ece');
const { RUST, sleep, startServer, account } = require('./server-lib');

const GOLDEN = path.join(__dirname, 'protocol.golden.json');
const PORT = 8290;
const PUSH_PORT = 8291;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'trillo-proto-'));
const DATA_FILE = path.join(TMP, 'server.json');
const cert = path.join(TMP, 'c.pem');
const transcript = [];

// ---- finto servizio push: decifra e controlla la firma come farebbe un browser vero
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost', '-addext', 'basicConstraints=critical,CA:FALSE', '-keyout', path.join(TMP, 'k.pem'), '-out', cert], { stdio: 'ignore' });
const ua = crypto.createECDH('prime256v1');
const uaKeys = { p256dh: ua.generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
let vapidKey;
let pushes = [];
function checkVapid(auth) {
  const [, jwt, k] = /^vapid t=([^,]+), ?k=(.+)$/.exec(auth);
  const [h, c, s] = jwt.split('.');
  const raw = Buffer.from(k, 'base64url');
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') } });
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  return {
    chiave: k === vapidKey,
    firma: crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')),
    aud: claims.aud,
    sub: claims.sub,
    scadenza: claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 86400,
  };
}
const pushServer = https
  .createServer({ key: fs.readFileSync(path.join(TMP, 'k.pem')), cert: fs.readFileSync(cert) }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c)).on('end', () => {
      const plain = ece.decrypt(Buffer.concat(chunks), { version: 'aes128gcm', privateKey: ua, authSecret: uaKeys.auth });
      const { ttl, urgency, topic, 'content-encoding': encoding } = req.headers;
      pushes.push({ path: req.url, ttl, urgency, topic, encoding, vapid: checkVapid(req.headers.authorization), dati: JSON.parse(plain) });
      res.writeHead(req.url === '/scaduta' ? 410 : 201).end();
    });
  })
  .listen(PUSH_PORT);

// ---- trascrizione: i valori casuali e le date diventano segnaposto
function clean(v, key) {
  if (Array.isArray(v)) return v.map((x) => clean(x));
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, clean(v[k], k)]));
  if (['token', 'pid'].includes(key) && typeof v === 'string') return `<${key} ${v.length}>`;
  if (['ts', 'expires', 'created'].includes(key)) return Math.abs(v - Date.now()) < 40 * 86400e3 ? `<${key}>` : v;
  if (typeof v === 'string' && v.length > 200) return `<${v.length} caratteri>`;
  return v;
}
const http_ = (name, r) => transcript.push({ passo: name, http: clean(r) });

(async () => {
  const s = await startServer(process.env.SERVER_CMD || RUST, PORT, {
    DATA_FILE, ICE_SERVERS: '[{"urls":"stun:prova"}]', NODE_EXTRA_CA_CERTS: cert, SSL_CERT_FILE: cert,
  });
  const socks = {};
  // esegue un passo, aspetta che arrivi tutto e annota cosa ha ricevuto ogni finestra
  async function step(name, fn) {
    pushes = [];
    const out = fn && (await fn());
    await sleep(120);
    const got = {};
    for (const [n, c] of Object.entries(socks)) if (c.got.length) got[n] = c.got.splice(0).map((m) => clean(m));
    const entry = { passo: name, ricevuto: got };
    if (pushes.length) entry.push = pushes.sort((a, b) => (a.path < b.path ? -1 : 1)).map((p) => clean(p));
    transcript.push(entry);
    return out;
  }
  const open = async (name, q) => (socks[name] = await s.connect(q));
  try {
    // ------------------------------------------------ pagine e API
    for (const p of ['/', '/index.html', '/app.js', '/sw.js', '/manifest.webmanifest', '/icon-192.png', '/icon.svg', '/styles.css', '/non-esiste', '/%2e%2e/package.json']) {
      const r = await fetch(s.base + p);
      const h = Object.fromEntries(['content-type', 'cache-control', 'content-security-policy', 'referrer-policy', 'x-content-type-options', 'permissions-policy'].map((k) => [k, r.headers.get(k)]));
      if (r.status !== 200) delete h['content-type'];
      const bytes = Buffer.from(await r.arrayBuffer());
      const file = path.join(__dirname, '..', 'public', p === '/' ? 'index.html' : p);
      http_('GET ' + p, { status: r.status, h, uguale: r.status === 200 && bytes.equals(fs.readFileSync(file)) });
    }
    http_('fuori dalla cartella', { trovato: (await fetch(s.base + '/..%2fserver.js')).ok });
    for (const p of ['/api/config', '/api/niente']) {
      const r = await fetch(s.base + p);
      http_('GET ' + p, { status: r.status, body: await r.json() });
    }
    vapidKey = (await (await fetch(s.base + '/api/push-key')).json()).key;
    http_('push-key', { byte: Buffer.from(vapidKey, 'base64url').length });

    const pq = (c) => c.repeat(1579);
    const reg = async (n, extra) => {
      const r = await s.post('/api/register', account(n, extra));
      http_('registra ' + n, r);
      return r.body.token;
    };
    const T = { anna: await reg('anna', { displayName: '  Anna  ' }), bob: await reg('bob', { pqPublicKey: pq('b') }), carla: await reg('carla'), dino: await reg('dino') };
    http_('nome maiuscolo gia\' preso', await s.post('/api/register', account('ANNA')));
    http_('nome non valido', await s.post('/api/register', account('no spazi')));
    http_('chiave privata nel jwk', await s.post('/api/register', account('ema', { publicKey: { kty: 'EC', crv: 'P-256', x: 'a', y: 'b', d: 'c' } })));
    http_('nome lungo', await s.post('/api/register', account('ema', { displayName: 'x'.repeat(65) })));
    http_('pq non valida', await s.post('/api/register', account('ema', { pqPublicKey: 'corta' })));
    http_('senza chiave cifrata', await s.post('/api/register', account('ema', { encPrivateKey: { salt: 'a' } })));
    http_('json rotto', await s.post('/api/login', '{'));
    http_('percorso ignoto', await s.post('/api/boh', {}));
    http_('login', await s.post('/api/login', { username: 'Anna', authKey: 'chiave-anna' }));
    http_('login errato', await s.post('/api/login', { username: 'anna', authKey: 'no' }));
    http_('login ignoto', await s.post('/api/login', { username: 'nessuno', authKey: 'no' }));
    const salt = async (u) => (await (await fetch(s.base + '/api/prelogin?username=' + u)).json()).authSalt;
    const fake = await salt('nessuno');
    http_('prelogin', { anna: await salt('Anna'), finto: fake.length, stabile: fake === (await salt('nessuno')), diverso: fake !== (await salt('altro')) });

    // ------------------------------------------------ presenza e inviti
    await step('anna si collega', () => open('anna1', 'token=' + T.anna));
    await step('token errato', () => open('intruso', 'token=boh'));
    delete socks.intruso;
    await step('bob si collega', () => open('bob', 'token=' + T.bob));
    const invite = async (from, to, sock) => {
      await step(`${from} invita`, () => socks[sock].send({ t: 'invite-create', reqId: 7 }));
      const db = JSON.parse(await readDb());
      const token = Object.entries(db.invites).find(([, i]) => i.from === from)[0];
      await step(`${to} guarda l'invito`, () => socks[to].send({ t: 'invite-info', token, reqId: 'r1' }));
      await step('invito a se stessi', () => socks[sock].send({ t: 'invite-accept', token, reqId: 2 }));
      await step(`${to} accetta`, () => socks[to].send({ t: 'invite-accept', token, reqId: 3 }));
      await step('invito gia\' usato', () => socks[to].send({ t: 'invite-accept', token, reqId: 4 }));
    };
    const readDb = async () => (await sleep(400), fs.readFileSync(DATA_FILE, 'utf8'));
    await invite('anna', 'bob', 'anna1');
    await step('carla si collega', () => open('carla', 'token=' + T.carla));
    await invite('anna', 'carla', 'anna1');
    await step('seconda finestra di anna', () => open('anna2', 'token=' + T.anna));
    await step('stato e nome', () => socks.anna1.send({ t: 'presence', status: 'busy', psm: '😀'.repeat(80), displayName: ' Anna B ' }));
    await step('stato non valido', () => socks.anna1.send({ t: 'presence', status: 'boh', displayName: '' }));
    await step('invisibile', () => socks.anna1.send({ t: 'presence', status: 'invisible' }));
    await step('di nuovo online', () => socks.anna2.send({ t: 'presence', status: 'online', psm: '' }));
    await step('messaggi malformati', () => ['{', 'null', '3', '{}', '{"t":5}', '{"t":"boh"}', '{"t":"relay"}'].forEach((m) => socks.anna1.send(m)));
    await step('ping', () => socks.anna1.send({ t: 'ping' }));

    // ------------------------------------------------ segnali, post-quantistica, messaggi
    await step('segnali in ordine a tutte le finestre', () => [1, 2, 3].forEach((n) => socks.bob.send({ t: 'signal', to: 'anna', data: 's' + n })));
    await step('segnale a un estraneo', () => socks.bob.send({ t: 'signal', to: 'carla', data: 'x' }));
    await step('segnale troppo grande', () => socks.bob.send({ t: 'signal', to: 'anna', data: 'x'.repeat(65537) }));
    await step('pq-ct', () => socks.anna1.send({ t: 'pq-ct', to: 'bob', data: 'ct' }));
    await step('pq-ct una volta sola', () => socks.anna1.send({ t: 'pq-ct', to: 'bob', data: 'altro' }));
    http_('pq-upgrade', await s.post('/api/pq-upgrade', { token: T.anna, pqPublicKey: pq('a'), encPrivateKey: { salt: 'n', iv: 'n', data: 'n' } }));
    await step('avviso di pq-upgrade');
    http_('pq-upgrade ripetuto', await s.post('/api/pq-upgrade', { token: T.anna, pqPublicKey: pq('a'), encPrivateKey: { salt: 'n', iv: 'n', data: 'n' } }));
    http_('pq-upgrade senza sessione', await s.post('/api/pq-upgrade', { token: 'boh' }));
    http_('pq-upgrade errato', await s.post('/api/pq-upgrade', { token: T.carla, pqPublicKey: 'x' }));
    await step('messaggio', () => socks.bob.send({ t: 'relay', to: 'anna', id: 'm1', data: '2.iv.ct' }));
    await step('conferma', () => socks.anna1.send({ t: 'relay-ack', ids: ['m1', 'boh', 3] }));
    await step('bob si scollega', () => socks.bob.ws.close());
    await step('messaggi per bob offline', () => ['m2', 'm3'].forEach((id) => socks.anna1.send({ t: 'relay', to: 'bob', id, data: id })));
    await step('bob torna', () => open('bob', 'token=' + T.bob));
    await step('bob conferma', () => socks.bob.send({ t: 'relay-ack', ids: ['m2', 'm3'] }));
    await step('messaggio da 3 MB', () => socks.bob.send({ t: 'relay', to: 'anna', id: 'big', data: 'x'.repeat(3e6) }));
    await step('conferma', () => socks.anna1.send({ t: 'relay-ack', ids: ['big'] }));

    // ------------------------------------------------ notifiche push
    const sub = (p) => ({ t: 'push-subscribe', sub: { endpoint: `https://localhost:${PUSH_PORT}/${p}`, keys: uaKeys } });
    await step('iscrizioni', () => [sub('bob'), sub('scaduta'), { t: 'push-subscribe', sub: { endpoint: 'http://no', keys: uaKeys } }].forEach((m) => socks.bob.send(m)));
    await step('bob guarda l\'app: niente push', () => socks.anna1.send({ t: 'notify', to: 'bob', kind: 'msg' }));
    await step('bob in background', () => socks.bob.send({ t: 'visibility', hidden: true, bg: true }));
    await step('push di un messaggio', () => (socks.anna1.send({ t: 'notify', to: 'bob', kind: 'msg' }), sleep(400)));
    await step('push ravvicinata e tipo ignoto', () => ['msg', 'boh'].forEach((kind) => socks.anna1.send({ t: 'notify', to: 'bob', kind })));
    await step('trillo via server', () => (socks.anna1.send({ t: 'relay', to: 'bob', id: 'n1', data: 'x', notify: 'nudge' }), sleep(300)));
    await step('squillo', () => (socks.anna1.send({ t: 'ring', to: 'bob', video: true, reqId: 9 }), sleep(300)));
    await step('squillo a chi non ha iscrizioni', () => socks.anna1.send({ t: 'ring', to: 'carla', reqId: 10 }));
    await step('disiscrizione', () => socks.bob.send({ t: 'push-unsubscribe', endpoint: `https://localhost:${PUSH_PORT}/bob` }));
    await step('squillo dopo la disiscrizione', () => socks.anna1.send({ t: 'ring', to: 'bob', reqId: 11 }));
    await step('bob torna davanti', () => socks.bob.send({ t: 'visibility', hidden: false, bg: true }));

    // ------------------------------------------------ gruppi
    const gid = 'gruppo-di-prova-1';
    const env = (us, e) => Object.fromEntries(us.map((u) => [u, `busta-${u}-${e}`]));
    const all = ['anna', 'bob', 'carla'];
    const group = (t, epoch, members, more) => ({ t, gid, epoch, members, env: env(members, epoch), reqId: epoch, ...more });
    await step('gruppo con un estraneo', () => socks.bob.send(group('group-create', 1, ['bob', 'carla'])));
    await step('gruppo senza una busta', () => socks.anna1.send(group('group-create', 1, all, { env: env(['anna', 'bob'], 1) })));
    await step('gruppo da soli', () => socks.anna1.send(group('group-create', 1, ['anna'])));
    await step('gruppo con id non valido', () => socks.anna1.send(group('group-create', 1, all, { gid: 'x' })));
    await step('crea gruppo', () => socks.anna1.send(group('group-create', 1, all)));
    await step('gruppo gia\' esistente', () => socks.anna1.send(group('group-create', 1, all)));
    await step('modifica da chi non e\' proprietario', () => socks.bob.send(group('group-update', 2, all)));
    await step('epoca sbagliata', () => socks.anna1.send(group('group-update', 5, all)));
    await step('messaggio di gruppo', () => socks.bob.send({ t: 'group-relay', gid, id: 'g1', data: 'g1.iv.ct' }));
    await step('conferme', () => ['anna1', 'carla'].forEach((n) => socks[n].send({ t: 'relay-ack', ids: ['g1'] })));
    for (let e = 2; e <= 6; e++) await step('epoca ' + e, () => socks.anna1.send(group('group-update', e, all)));
    await step('carla ritrova le ultime epoche', () => open('carla2', 'token=' + T.carla));
    await step('carla esce', () => socks.carla.send({ t: 'group-leave', gid }));
    await step('carla non puo\' piu\' scrivere', () => socks.carla.send({ t: 'group-relay', gid, id: 'g2', data: 'x' }));
    await step('chiave nuova senza carla', () => socks.anna1.send(group('group-update', 7, ['anna', 'bob'])));
    await step('carla rientra', () => socks.anna1.send(group('group-update', 8, all)));
    await step('carla tolta', () => socks.anna1.send(group('group-update', 9, ['anna', 'bob'])));
    await step('carla rientra', () => socks.anna1.send(group('group-update', 10, all)));
    await step('fine amicizia', () => socks.carla.send({ t: 'friend-remove', username: 'anna' }));
    await step('bob lascia: gruppo chiuso', () => socks.bob.send({ t: 'group-leave', gid }));
    await step('ricrea e chiudi', () => (socks.anna1.send(group('group-create', 1, ['anna', 'bob'])), socks.anna1.send({ t: 'group-leave', gid })));

    // ------------------------------------------------ riunioni
    const room = 'stanza-di-prova-01';
    await step('sala vuota', async () => (await open('ospite', 'meet=1')).send({ t: 'meet-knock', room, data: 'ciao' }));
    await step('un ospite non puo\' ospitare', () => socks.ospite.send({ t: 'meet-open', room }));
    await step('anna ospita', async () => (await open('host', 'meet=1&token=' + T.anna)).send({ t: 'meet-open', room }));
    await step('stanza di un altro', async () => (await open('altro', 'meet=1&token=' + T.bob)).send({ t: 'meet-open', room }));
    const pidOf = (raw) => raw.find((m) => m.pid).pid;
    let pid;
    await step('bussa', async () => {
      socks.ospite.send({ t: 'meet-knock', room, data: 'nome cifrato' });
      await sleep(80);
      pid = pidOf(socks.host.got);
    });
    await step('segnale prima di entrare', () => (socks.ospite.send({ t: 'meet-signal', data: 'x' }), socks.host.send({ t: 'meet-signal', pid, data: 'x' })));
    await step('ammesso', () => socks.host.send({ t: 'meet-admit', pid }));
    await step('segnali', () => (socks.ospite.send({ t: 'meet-signal', data: 'da ospite' }), socks.host.send({ t: 'meet-signal', pid, data: 'da host' })));
    await step('un ospite non decide', () => socks.ospite.send({ t: 'meet-kick', pid }));
    await step('bob bussa ed e\' respinto', async () => {
      socks.altro.send({ t: 'meet-knock', room, data: 'bob' });
      await sleep(80);
      socks.host.send({ t: 'meet-deny', pid: pidOf(socks.host.got) });
    });
    await step('l\'ospite esce', () => socks.ospite.send({ t: 'meet-leave' }));
    await step('l\'ospite ribussa', () => socks.ospite.send({ t: 'meet-knock', room, data: 'ancora' }));
    await step('l\'host riapre la pagina', async () => (await open('host2', 'meet=1&token=' + T.anna)).send({ t: 'meet-open', room }));
    await step('l\'ospite ribussa', () => socks.ospite.send({ t: 'meet-knock', room, data: 'ancora' }));
    await step('l\'host chiude', () => socks.host2.ws.close());

    // ------------------------------------------------ uscita e limite di tentativi
    await step('anna chiude una finestra', () => socks.anna2.ws.close());
    await step('anna chiude l\'ultima', () => socks.anna1.ws.close());
    http_('logout', await s.post('/api/logout', { token: T.anna }));
    await step('sessione chiusa', () => open('anna1', 'token=' + T.anna));
    const codes = [];
    for (let i = 0; i < 32; i++) codes.push((await s.post('/api/login', { username: 'nessuno', authKey: 'x' }, { 'X-Forwarded-For': '10.0.0.1', 'X-Real-IP': '10.0.0.1' })).status);
    http_('limite di tentativi', { codes, altroIp: (await s.post('/api/login', { username: 'anna', authKey: 'chiave-anna' }, { 'X-Forwarded-For': '10.0.0.2', 'X-Real-IP': '10.0.0.2' })).status });

    const db = JSON.parse(await readDb());
    for (const u of Object.values(db.users)) (u.hashSalt = u.hashSalt.length), (u.authHash = u.authHash.length);
    db.sessions = Object.values(db.sessions);
    db.vapid = [db.vapid.publicKey.length, db.vapid.privateKey.length];
    db.secret = db.secret.length;
    transcript.push({ passo: 'file dati', db: clean(db) });
  } finally {
    await s.stop();
    pushServer.close();
    fs.rmSync(TMP, { recursive: true });
  }

  const json = JSON.stringify(transcript, null, 1) + '\n';
  if (process.argv.includes('--write')) {
    fs.writeFileSync(GOLDEN, json);
    console.log('[protocol] riferimento scritto:', transcript.length, 'passi');
    process.exit(0);
  }
  const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
  let wrong = golden.length !== transcript.length ? 1 : 0;
  golden.forEach((g, i) => {
    if (JSON.stringify(g) === JSON.stringify(transcript[i])) return;
    wrong++;
    console.error(`DIVERSO: ${g.passo}\n  atteso   ${JSON.stringify(g)}\n  ricevuto ${JSON.stringify(transcript[i])}`);
  });
  console.log(wrong ? `[protocol] FALLITO: ${wrong} differenze` : `[protocol] TUTTO OK: ${golden.length} passi uguali al server Node`);
  process.exit(wrong ? 1 : 0);
})().catch((e) => {
  console.error('FALLITO', e);
  process.exit(1);
});
