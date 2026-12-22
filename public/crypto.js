// Crittografia lato client: WebCrypto + ML-KEM-768 (post-quantistico, FIPS 203)
// da @noble/post-quantum, incluso come file statico in vendor/.
import { ml_kem768 } from './vendor/noble-pq.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = crypto.subtle;

export const b64 = {
  enc(buf) {
    const bytes = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec(str) {
    const s = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  },
};

export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
export const randomId = () => b64.enc(randomBytes(12));

const PBKDF2_ITER = 310000;

async function pbkdf2Bits(password, salt, info) {
  const base = await subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(info + ':' + salt), iterations: PBKDF2_ITER }, base, 256);
}

// Chiave di autenticazione: e' cio' che mandiamo al server al posto della password.
// La password vera non lascia mai il browser.
export async function deriveAuthKey(password, authSalt) {
  return b64.enc(await pbkdf2Bits(password, authSalt, 'trillo-auth'));
}

// Chiave che cifra la chiave privata dell'utente prima di salvarla sul server.
async function deriveWrapKey(password, salt) {
  const bits = await pbkdf2Bits(password, salt, 'trillo-wrap');
  return subtle.importKey('raw', bits, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function generateIdentity() {
  return subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
}

export async function exportPublic(key) {
  const j = await subtle.exportKey('jwk', key);
  return { kty: 'EC', crv: 'P-256', x: j.x, y: j.y };
}

// Il contenitore cifrato con la password contiene la chiave ECDH (JWK) e, dalla
// v0.3, il seme da 64 byte della chiave post-quantistica ML-KEM-768.
// Formato legacy (v0.1/v0.2): il JWK da solo.
export async function wrapPrivateKey(privateKey, password, pqSeed) {
  const salt = b64.enc(randomBytes(16));
  const iv = randomBytes(12);
  const jwk = privateKey.kty ? privateKey : await subtle.exportKey('jwk', privateKey);
  const k = await deriveWrapKey(password, salt);
  const inner = pqSeed ? { v: 2, ec: jwk, pq: b64.enc(pqSeed) } : jwk;
  const data = await subtle.encrypt({ name: 'AES-GCM', iv }, k, enc.encode(JSON.stringify(inner)));
  return { salt, iv: b64.enc(iv), data: b64.enc(data) };
}

// Restituisce { privateKey, pqSeed, jwk }. pqSeed e' null per gli account creati
// prima della crittografia post-quantistica (vanno aggiornati al login).
// jwk serve solo per ricifrare il contenitore durante l'aggiornamento: va scartato subito.
export async function unwrapPrivateKey(blob, password) {
  const k = await deriveWrapKey(password, blob.salt);
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: b64.dec(blob.iv) }, k, b64.dec(blob.data));
  const inner = JSON.parse(dec.decode(plain));
  const jwk = inner.v === 2 ? inner.ec : inner;
  const pqSeed = inner.v === 2 ? b64.dec(inner.pq) : null;
  // Importata come NON esportabile: da qui in poi nessuno script puo' estrarla.
  const privateKey = await subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { privateKey, pqSeed, jwk: pqSeed ? null : jwk };
}

// ------------------------------------------------- post-quantistico (ML-KEM-768)
// Ogni utente ha, oltre alla chiave ECDH P-256, una coppia ML-KEM-768 derivata da
// un seme di 64 byte. Per ogni amicizia ciascuno dei due "incapsula" un segreto
// verso la chiave ML-KEM dell'altro; la chiave dell'amicizia v2 e' HKDF di
// ECDH || segreto A->B || segreto B->A. E' ibrida: resta sicura finche' regge
// ALMENO UNO tra P-256 e ML-KEM, quindi anche contro un futuro computer
// quantistico che decifri il traffico registrato oggi.
export const PQ_SEED_BYTES = 64;
export const newPqSeed = () => randomBytes(PQ_SEED_BYTES);

export function pqKeys(seed) {
  const { publicKey, secretKey } = ml_kem768.keygen(seed);
  return { publicKey: b64.enc(publicKey), secretKey };
}

async function sha256b64(bytes) {
  return b64.enc(await subtle.digest('SHA-256', bytes));
}
export const pqKeyId = (pqPublicKey) => sha256b64(b64.dec(pqPublicKey));

async function hkdfBytes(ikm, salt, info, len) {
  const k = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode(salt), info: enc.encode(info) }, k, len * 8));
}

// Incapsulamento DETERMINISTICO: la casualita' (32 byte) e' derivata dal nostro seme,
// dai nomi e dalla chiave dell'amico. Cosi' ogni nostro dispositivo ricalcola lo
// stesso segreto senza doverlo salvare da nessuna parte.
export async function pqEncapsulate(mySeed, myUsername, theirPqPublicKey, theirUsername) {
  const pk = b64.dec(theirPqPublicKey);
  const info = `${myUsername}>${theirUsername}|${await sha256b64(pk)}`;
  const m = await hkdfBytes(mySeed, 'trillo-pq-encaps-v1', info, 32);
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(pk, m);
  return { cipherText: b64.enc(cipherText), sharedSecret };
}

export function pqDecapsulate(mySeed, cipherText) {
  const { secretKey } = ml_kem768.keygen(mySeed);
  return ml_kem768.decapsulate(b64.dec(cipherText), secretKey);
}

// Chiave ibrida v2 per un'amicizia. ssOut = segreto che IO ho incapsulato verso
// l'amico, ssIn = quello che l'amico ha incapsulato verso di me.
export async function deriveHybridFriendKey(myPrivate, myUsername, theirPublicJwk, theirUsername, ssOut, ssIn) {
  const pub = await subtle.importKey('jwk', theirPublicJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: pub }, myPrivate, 256));
  // Ordine canonico: prima il segreto incapsulato dall'utente col nome "minore".
  const [first, second] = myUsername < theirUsername ? [ssOut, ssIn] : [ssIn, ssOut];
  const ikm = new Uint8Array([...ecdh, ...first, ...second]);
  const hk = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  ecdh.fill(0);
  ikm.fill(0);
  const names = [myUsername, theirUsername].sort().join('|');
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('trillo-v2-hybrid-p256-mlkem768'), info: enc.encode(names) },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

// Impronta della chiave pubblica: SHA-256 di x||y, prime 15 byte in base64url (20 caratteri).
export async function fingerprint(pubJwk) {
  const raw = new Uint8Array([...b64.dec(pubJwk.x), ...b64.dec(pubJwk.y)]);
  const h = new Uint8Array(await subtle.digest('SHA-256', raw));
  return b64.enc(h.slice(0, 15));
}

// "Numero di sicurezza" leggibile, uguale per entrambi gli amici.
export async function safetyNumber(pubA, pubB) {
  const [fa, fb] = [await fingerprint(pubA), await fingerprint(pubB)].sort();
  const h = new Uint8Array(await subtle.digest('SHA-256', enc.encode(fa + fb)));
  const groups = [];
  for (let i = 0; i < 12; i += 2) groups.push(String(((h[i] << 8) | h[i + 1]) % 100000).padStart(5, '0'));
  return groups.join(' ');
}

// Chiave condivisa per un'amicizia: ECDH + HKDF legato ai due nomi utente.
export async function deriveFriendKey(myPrivate, myUsername, theirPublicJwk, theirUsername) {
  const pub = await subtle.importKey('jwk', theirPublicJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: pub }, myPrivate, 256);
  const hk = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const names = [myUsername, theirUsername].sort().join('|');
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('trillo-v1'), info: enc.encode(names) },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

// Cifra un oggetto. "aad" lega il messaggio al mittente/destinatario, cosi'
// il server non puo' riutilizzarlo in un'altra direzione.
// Con version=2 (chiave ibrida) il formato diventa "2.iv.ct" e la versione entra
// anche nei dati autenticati, cosi' non si puo' spacciare un v2 per un v1.
export async function seal(key, obj, aad, version = 1) {
  const iv = randomBytes(12);
  const ad = version === 2 ? 'v2|' + aad : aad;
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(ad) }, key, enc.encode(JSON.stringify(obj)));
  return (version === 2 ? '2.' : '') + b64.enc(iv) + '.' + b64.enc(ct);
}

// Versione di un messaggio sigillato: 2 se ibrido post-quantistico, altrimenti 1.
export const sealedVersion = (sealed) => (sealed.startsWith('2.') && sealed.split('.').length === 3 ? 2 : 1);

export async function open(key, sealed, aad) {
  if (sealedVersion(sealed) === 2) {
    sealed = sealed.slice(2);
    aad = 'v2|' + aad;
  }
  const [iv, ct] = sealed.split('.');
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: b64.dec(iv), additionalData: enc.encode(aad) }, key, b64.dec(ct));
  return JSON.parse(dec.decode(plain));
}

export async function blobToB64(blob) {
  return b64.enc(await blob.arrayBuffer());
}
export function b64ToBlob(s, type) {
  return new Blob([b64.dec(s)], { type });
}

// Chiave di una riunione: derivata dal segreto che sta solo nel link (dopo il #),
// quindi il server non la conosce mai.
export async function deriveRoomKey(secret) {
  const hk = await subtle.importKey('raw', b64.dec(secret), 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('trillo-meet-v1'), info: enc.encode('signal') },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

// ------------------------------------------------------------------ gruppi
// Ogni gruppo ha una chiave AES-256 casuale per "epoca": il proprietario la genera
// e la mette in una busta per ciascun membro, sigillata con la chiave della loro
// amicizia (ibrida P-256 + ML-KEM-768 quando attiva). Ogni cambio di membri o di
// nome porta una chiave nuova, cosi' chi esce non legge i messaggi successivi.
// AES-256 con una chiave casuale e' gia' resistente ai computer quantistici: la
// parte delicata e' la distribuzione, che passa dalle chiavi ibride.
export const newGroupKeyRaw = () => randomBytes(32);

export function importGroupKey(raw) {
  return subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// Chiave per le buste destinate a se stessi (gli altri propri dispositivi):
// ECDH con la propria chiave pubblica + ML-KEM verso se stessi, deterministico.
export async function deriveSelfKey(myPrivate, myUsername, myPublicJwk, pqSeed, myPqPublicKey) {
  if (pqSeed && myPqPublicKey) {
    const { sharedSecret } = await pqEncapsulate(pqSeed, myUsername, myPqPublicKey, myUsername);
    return { key: await deriveHybridFriendKey(myPrivate, myUsername, myPublicJwk, myUsername, sharedSecret, sharedSecret), version: 2 };
  }
  return { key: await deriveFriendKey(myPrivate, myUsername, myPublicJwk, myUsername), version: 1 };
}

// Messaggio di gruppo: "g<epoca>.iv.ct". Il mittente (attestato dal server) e
// l'epoca entrano nei dati autenticati, il gruppo pure.
const groupAad = (gid, epoch, from) => `grp|${gid}|${epoch}|${from}`;

export async function sealGroup(key, gid, epoch, from, obj) {
  const iv = randomBytes(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(groupAad(gid, epoch, from)) }, key, enc.encode(JSON.stringify(obj)));
  return `g${epoch}.${b64.enc(iv)}.${b64.enc(ct)}`;
}

export function groupEpochOf(sealed) {
  const m = /^g(\d{1,9})\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.exec(sealed);
  return m ? Number(m[1]) : null;
}

export async function openGroup(key, gid, from, sealed) {
  const [head, iv, ct] = sealed.split('.');
  const epoch = Number(head.slice(1));
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: b64.dec(iv), additionalData: enc.encode(groupAad(gid, epoch, from)) }, key, b64.dec(ct));
  return JSON.parse(dec.decode(plain));
}
