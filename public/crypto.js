// Crittografia lato client (WebCrypto). Nessuna libreria esterna.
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

export async function wrapPrivateKey(privateKey, password) {
  const salt = b64.enc(randomBytes(16));
  const iv = randomBytes(12);
  const jwk = await subtle.exportKey('jwk', privateKey);
  const k = await deriveWrapKey(password, salt);
  const data = await subtle.encrypt({ name: 'AES-GCM', iv }, k, enc.encode(JSON.stringify(jwk)));
  return { salt, iv: b64.enc(iv), data: b64.enc(data) };
}

export async function unwrapPrivateKey(blob, password) {
  const k = await deriveWrapKey(password, blob.salt);
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: b64.dec(blob.iv) }, k, b64.dec(blob.data));
  const jwk = JSON.parse(dec.decode(plain));
  // Importata come NON esportabile: da qui in poi nessuno script puo' estrarla.
  return subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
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
export async function seal(key, obj, aad) {
  const iv = randomBytes(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(JSON.stringify(obj)));
  return b64.enc(iv) + '.' + b64.enc(ct);
}

export async function open(key, sealed, aad) {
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
