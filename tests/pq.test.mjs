// Test della crittografia post-quantistica (crypto.js) in Node, senza browser.
// Uso: npm run test:pq
import { mkdtempSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const dir = mkdtempSync(join(tmpdir(), 'trillo-pq-'));
mkdirSync(join(dir, 'vendor'));
writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
copyFileSync(join(root, 'crypto.js'), join(dir, 'crypto.js'));
copyFileSync(join(root, 'vendor', 'noble-pq.js'), join(dir, 'vendor', 'noble-pq.js'));
const C = await import(pathToFileURL(join(dir, 'crypto.js')).href);

let n = 0;
const test = async (name, fn) => {
  await fn();
  n++;
  console.log('ok -', name);
};

async function user(name) {
  const id = await C.generateIdentity();
  const pqSeed = C.newPqSeed();
  return { name, priv: id.privateKey, pub: await C.exportPublic(id.publicKey), pqSeed, pqPub: C.pqKeys(pqSeed).publicKey, id };
}

const alice = await user('alice');
const bob = await user('bob');

await test('contenitore v2 con seme ML-KEM e contenitore legacy', async () => {
  const blob = await C.wrapPrivateKey(alice.id.privateKey, 'pw', alice.pqSeed);
  const u = await C.unwrapPrivateKey(blob, 'pw');
  assert.deepEqual(u.pqSeed, alice.pqSeed);
  assert.equal(u.jwk, null);
  const legacy = await C.wrapPrivateKey(alice.id.privateKey, 'pw');
  const l = await C.unwrapPrivateKey(legacy, 'pw');
  assert.equal(l.pqSeed, null);
  assert.equal(l.jwk.kty, 'EC');
  // aggiornamento: ricifra il JWK legacy aggiungendo il seme
  const up = await C.unwrapPrivateKey(await C.wrapPrivateKey(l.jwk, 'pw', alice.pqSeed), 'pw');
  assert.deepEqual(up.pqSeed, alice.pqSeed);
  await assert.rejects(C.unwrapPrivateKey(blob, 'sbagliata'));
});

await test('chiave pubblica ML-KEM-768 di 1579 caratteri (come si aspetta il server)', () => {
  assert.match(alice.pqPub, /^[A-Za-z0-9_-]{1579}$/);
});

await test('incapsulamento deterministico (stesso risultato su ogni dispositivo)', async () => {
  const a = await C.pqEncapsulate(alice.pqSeed, 'alice', bob.pqPub, 'bob');
  const b = await C.pqEncapsulate(alice.pqSeed, 'alice', bob.pqPub, 'bob');
  assert.equal(a.cipherText, b.cipherText);
  assert.deepEqual(a.sharedSecret, b.sharedSecret);
  assert.deepEqual(C.pqDecapsulate(bob.pqSeed, a.cipherText), a.sharedSecret);
});

await test('chiave ibrida uguale per entrambi e diversa dalla classica', async () => {
  const ab = await C.pqEncapsulate(alice.pqSeed, 'alice', bob.pqPub, 'bob');
  const ba = await C.pqEncapsulate(bob.pqSeed, 'bob', alice.pqPub, 'alice');
  const kA = await C.deriveHybridFriendKey(alice.priv, 'alice', bob.pub, 'bob', ab.sharedSecret, C.pqDecapsulate(alice.pqSeed, ba.cipherText));
  const kB = await C.deriveHybridFriendKey(bob.priv, 'bob', alice.pub, 'alice', ba.sharedSecret, C.pqDecapsulate(bob.pqSeed, ab.cipherText));
  const kA1 = await C.deriveFriendKey(alice.priv, 'alice', bob.pub, 'bob');
  const sealed = await C.seal(kA, { k: 'msg', text: 'ciao' }, 'alice>bob', 2);
  assert.equal(C.sealedVersion(sealed), 2);
  assert.deepEqual(await C.open(kB, sealed, 'alice>bob'), { k: 'msg', text: 'ciao' });
  await assert.rejects(C.open(kA1, sealed, 'alice>bob'), 'la chiave classica non apre un v2');
  await assert.rejects(C.open(kB, sealed, 'bob>alice'), 'direzione sbagliata');
  await assert.rejects(C.open(kB, sealed.slice(2), 'alice>bob'), 'togliere il "2." non trasforma un v2 in v1');
  // un segreto ML-KEM sbagliato (es. chiave sostituita) da' una chiave diversa
  const evil = await user('mallory');
  const ev = await C.pqEncapsulate(evil.pqSeed, 'bob', alice.pqPub, 'alice');
  const kBad = await C.deriveHybridFriendKey(bob.priv, 'bob', alice.pub, 'alice', ev.sharedSecret, C.pqDecapsulate(bob.pqSeed, ab.cipherText));
  await assert.rejects(C.open(kBad, sealed, 'alice>bob'));
});

await test('messaggi v1 invariati (compatibilità)', async () => {
  const k1 = await C.deriveFriendKey(alice.priv, 'alice', bob.pub, 'bob');
  const k2 = await C.deriveFriendKey(bob.priv, 'bob', alice.pub, 'alice');
  const sealed = await C.seal(k1, { x: 1 }, 'alice>bob');
  assert.equal(C.sealedVersion(sealed), 1);
  assert.equal(sealed.split('.').length, 2);
  assert.deepEqual(await C.open(k2, sealed, 'alice>bob'), { x: 1 });
});

console.log(`\n${n} test superati`);
