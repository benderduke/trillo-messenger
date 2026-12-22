// Passaggio di un server esistente da Node a Rust e ritorno, sullo stesso file dati.
//   npm run test:migration
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { NODE, RUST, sleep, startServer, account } = require('./server-lib');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'trillo-migra-'));
const DATA_FILE = path.join(TMP, 'server.json');
const PORT = 8295;
const readDb = () => JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
const start = (cmd) => startServer(cmd, PORT, { DATA_FILE });

(async () => {
  // ---- Node: due amici, un messaggio in coda, un'iscrizione alle notifiche
  let s = await start(NODE);
  const reg = async (u) => (await s.post('/api/register', account(u))).body.token;
  const [anna, bob] = [await reg('anna'), await reg('bob')];
  let a = await s.connect('token=' + anna);
  let b = await s.connect('token=' + bob);
  a.send({ t: 'invite-create' });
  await sleep(100);
  b.send({ t: 'invite-accept', token: a.got.find((m) => m.t === 'invite-created').token });
  b.send({ t: 'push-subscribe', sub: { endpoint: 'https://push.invalid/bob', keys: { p256dh: 'k', auth: 'a' } } });
  await sleep(50);
  b.ws.close();
  await sleep(50);
  a.send({ t: 'relay', to: 'bob', id: 'm1', data: 'da-node' });
  const key = await (await fetch(s.base + '/api/push-key')).json();
  const salt = await (await fetch(s.base + '/api/prelogin?username=fantasma')).json();
  await sleep(500);
  await s.stop();
  const before = readDb();
  fs.chmodSync(DATA_FILE, 0o640);

  // ---- Rust: stessi account, sessioni, amicizie, coda e chiavi
  s = await start(RUST);
  assert.deepEqual(await (await fetch(s.base + '/api/push-key')).json(), key, 'chiave VAPID');
  assert.deepEqual(await (await fetch(s.base + '/api/prelogin?username=fantasma')).json(), salt, 'sale finto');
  assert.equal((await s.post('/api/login', { username: 'anna', authKey: 'chiave-anna' })).status, 200, 'password');
  assert.equal((await s.post('/api/login', { username: 'anna', authKey: 'altra' })).status, 401);
  b = await s.connect('token=' + bob);
  await sleep(100);
  assert.deepEqual(b.got.find((m) => m.t === 'state').friends.map((f) => f.username), ['anna']);
  assert.equal(b.got.find((m) => m.t === 'relay-batch').items[0].data, 'da-node');
  b.send({ t: 'relay-ack', ids: ['m1'] });
  b.send({ t: 'relay', to: 'anna', id: 'm2', data: 'da-rust' });
  await reg('carla');
  // SIGTERM subito dopo: l'ultima modifica non si deve perdere
  await s.stop();
  const after = readDb();
  assert.deepEqual(after.push, before.push);
  assert.deepEqual(after.vapid, before.vapid);
  assert.deepEqual(after.friendships, before.friendships);
  assert.equal(after.users.anna.authHash, before.users.anna.authHash);
  assert.ok(after.users.carla, 'registrazione fatta un attimo prima dello stop');
  assert.equal(fs.statSync(DATA_FILE).mode & 0o777, 0o640, 'permessi del file');

  // ---- ritorno a Node: funziona ancora tutto, compreso l'account creato con Rust
  s = await start(NODE);
  assert.equal((await s.post('/api/login', { username: 'carla', authKey: 'chiave-carla' })).status, 200);
  a = await s.connect('token=' + anna);
  await sleep(100);
  assert.equal(a.got.find((m) => m.t === 'relay-batch').items[0].data, 'da-rust');
  await s.stop();

  // ---- un file rovinato non viene mai sovrascritto
  fs.writeFileSync(DATA_FILE, '{"users": {"anna"');
  await assert.rejects(start(RUST));
  assert.equal(fs.readFileSync(DATA_FILE, 'utf8'), '{"users": {"anna"');
  fs.rmSync(TMP, { recursive: true });
  console.log('[migration] TUTTO OK: Node -> Rust -> Node');
})().catch((e) => {
  console.error('FALLITO', e);
  process.exit(1);
});
