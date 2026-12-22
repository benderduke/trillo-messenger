# Trillo Messenger · Analisi tecnica

| | |
|---|---|
| **Versione documentata** | 0.2.0 (branch `main`, commit `8d86588`) |
| **Data** | 5 dicembre 2026 |
| **Documento collegato** | [Analisi funzionale](analisi-funzionale.md) |

> I diagrammi sono in PlantUML (blocchi ` ```plantuml `). Le sezioni marcate 🟡 descrivono parti non ancora presenti su `main` (vedi [§16](#16-parti-non-ancora-su-main)).

---

## 1. Principi di progetto

1. **Il server sa il meno possibile.** Fa da centralino: autenticazione, presenza, inviti, inoltro di segnali e una coda temporanea di blob già cifrati. Non conserva cronologia.
2. **Cifratura end-to-end con sole API del browser.** WebCrypto (ECDH P-256, HKDF, AES-256-GCM, PBKDF2), nessuna libreria crittografica esterna.
3. **Peer-to-peer quando possibile.** WebRTC per chat, file, audio e video; il server è solo il ripiego per i messaggi verso chi è offline.
4. **Niente build, poche dipendenze.** Client in JavaScript “vanilla” a moduli ES; server Node.js con la sola dipendenza `ws`. Gira su un Raspberry Pi.
5. **Fiducia esplicita.** Amicizie solo via link con impronta della chiave, numero di sicurezza, avviso se una chiave cambia.

## 2. Architettura logica

```plantuml
@startuml componenti
!pragma layout smetana
skinparam componentStyle rectangle
title Architettura logica

package "Browser utente (PWA)" as BA {
  [index.html + app.js\nUI messenger, stato S] as APP
  [meet.html + meet.js\nriunioni] as MEET
  [crypto.js\nWebCrypto] as CRY
  [peer.js\nPeerLink (WebRTC)] as PEER
  [db.js\nLocalStore] as DB
  [sounds.js\nWeb Audio] as SND
  [sw.js\nService Worker] as SW
  database "IndexedDB\ntrillo-<utente>" as IDB
  database "localStorage /\nsessionStorage" as LS
}

node "Server Node.js (server.js)" as SRV {
  [HTTP statico\n+ API REST] as HTTP
  [WebSocket /ws\nmessenger] as WSM
  [WebSocket /ws?meet=1\nriunioni] as WSR
  database "data/server.json" as JSON
  collections "rooms (memoria)" as ROOMS
}

cloud "STUN / TURN" as ICE
node "Browser amico / partecipante" as BB

APP --> CRY
APP --> PEER
APP --> DB
APP --> SND
MEET --> CRY
MEET --> PEER
DB --> IDB
APP --> LS
MEET --> LS
SW ..> HTTP : cache della shell

APP --> HTTP : HTTPS (register, login,\nprelogin, config)
APP <--> WSM : WSS (presenza, inviti,\nsegnali cifrati, relay)
MEET <--> WSR : WSS (sala d'attesa,\nsegnali cifrati)
HTTP --> JSON
WSM --> JSON
WSR --> ROOMS
PEER <..> BB : WebRTC DTLS/SRTP\n(DataChannel + media)
PEER ..> ICE : ICE
@enduml
```

## 3. Struttura del repository

| Percorso | Righe | Contenuto |
|---|---:|---|
| `server.js` | 560 | Server HTTP + WebSocket: API, presenza, inviti, inoltro segnali, coda offline, stanze delle riunioni, persistenza JSON. |
| `public/index.html` | 143 | Shell dell'app messenger (schermata di accesso + interfaccia principale). |
| `public/app.js` | 1621 | Logica del messenger: autenticazione, connessione, amici, cifratura dei payload, chat, file, vocali, chiamate, creazione riunioni, UI. |
| `public/crypto.js` | 132 | Primitive crittografiche (derivazioni, chiavi di identità, chiavi di amicizia, `seal`/`open`, impronte, chiave stanza). |
| `public/peer.js` | 158 | Classe `PeerLink`: `RTCPeerConnection` con “perfect negotiation”, due DataChannel negoziati, invio file a pezzi, watchdog. |
| `public/db.js` | 72 | Classe `LocalStore` su IndexedDB (kv + messaggi). |
| `public/meet.html` / `meet.js` / `meet.css` | 94 / 765 / 60 | App delle riunioni (host e partecipanti). |
| `public/sounds.js` | 53 | Suoni sintetizzati con Web Audio API. |
| `public/sw.js` | 28 | Service worker (rete prima, cache come riserva). |
| `public/manifest.webmanifest`, `icon*` | | Manifest PWA e icone. |
| `tests/e2e.js`, `tests/meet-e2e.js` | 127 / 147 | Test end-to-end con Playwright e Chrome con media finti. |

## 4. Stack e dipendenze

| Livello | Tecnologia |
|---|---|
| Runtime server | Node.js ≥ 18, moduli `http`, `fs`, `crypto` |
| WebSocket | `ws` ^8 (unica dipendenza di produzione) |
| Client | HTML + CSS + JavaScript ES modules, nessun framework né bundler |
| Crittografia | WebCrypto (`crypto.subtle`) |
| Comunicazione P2P | WebRTC (`RTCPeerConnection`, `RTCDataChannel`, `getUserMedia`, `getDisplayMedia`) |
| Archivio client | IndexedDB, `localStorage`, `sessionStorage` |
| Test | `playwright-core` + Google Chrome di sistema |

## 5. Server

### 5.1 Configurazione

| Variabile | Default | Uso |
|---|---|---|
| `PORT` | `8080` | Porta HTTP (WebSocket sullo stesso server, percorso `/ws`). |
| `DATA_FILE` | `data/server.json` | File di persistenza. |
| `ICE_SERVERS` | `[{"urls":"stun:stun.l.google.com:19302"}]` | JSON con server STUN/TURN restituito da `/api/config`. |

Costanti principali in `server.js`: sessioni 30 giorni, inviti 7 giorni, coda offline 14 giorni, max 500 elementi in coda per utente, payload WebSocket max 4 MiB, body HTTP max 64 KiB, ping WebSocket ogni 30 s (chi non risponde al pong viene chiuso), pulizia delle scadenze ogni ora.

### 5.2 API HTTP

| Metodo e percorso | Input | Output | Note |
|---|---|---|---|
| `GET /api/prelogin?username=` | nome utente | `{ authSalt }` | Per utenti inesistenti restituisce un sale **deterministico** (HMAC del nome con un segreto del server): non rivela chi esiste. |
| `GET /api/config` | | `{ iceServers }` | Da `ICE_SERVERS`. |
| `POST /api/register` | `username, displayName, authKey, authSalt, publicKey (JWK), encPrivateKey {salt, iv, data}` | `{ token, user }` | Valida formato nome, JWK P-256 senza parte privata; salva `scrypt(authKey, hashSalt)`. |
| `POST /api/login` | `username, authKey` | `{ token, user }` (con `encPrivateKey`) | Rate limit 30 tentativi / 15 min per IP; confronto a tempo costante. |
| `POST /api/logout` | `token` | `{ ok }` | Cancella la sessione. |
| `GET /*` | | file da `public/` | Protezione da path traversal, `Cache-Control: no-cache`. |

Ogni risposta porta intestazioni di sicurezza: **CSP** (`default-src 'self'`, `script-src 'self'`, `connect-src 'self' blob: ws: wss:`, `frame-ancestors 'none'`…), `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Permissions-Policy: camera=(self), microphone=(self)`.

### 5.3 Modello dati del server

Tutto lo stato persistente sta in un unico oggetto serializzato in `DATA_FILE` (scrittura atomica: file `.tmp` + `rename`, con debounce di 200 ms).

```plantuml
@startuml modello-dati
!pragma layout smetana
hide circle
skinparam linetype ortho
title Modello dati persistente (data/server.json)

entity "users[username]" as U {
  displayName : string
  authSalt : string  <<sale PBKDF2 lato client>>
  hashSalt : string  <<sale scrypt lato server>>
  authHash : string  <<scrypt(authKey)>>
  publicKey : JWK P-256
  encPrivateKey : {salt, iv, data}
  psm : string  <<messaggio personale>>
  created : timestamp
}
entity "sessions[token]" as S {
  username
  expires
}
entity "friendships[]" as F {
  "a|b"  <<coppia ordinata>>
}
entity "invites[token]" as I {
  from : username
  expires
}
entity "queue[destinatario][]" as Q {
  id
  from : username
  data : blob cifrato
  ts
}
entity "secret" as X {
  string <<per sali fittizi>>
}

U ||--o{ S
U }o--o{ F
U ||--o{ I : crea
U ||--o{ Q : riceve
@enduml
```

Stato **solo in memoria**: `online` (utente → socket e stato di presenza), `rooms` (riunioni attive), contatori del rate limit.

### 5.4 Protocollo WebSocket del messenger

Connessione: `wss://host/ws?token=<sessione>`. Messaggi JSON con campo `t`. Il server inoltra segnali e relay **solo tra amici**.

| Direzione | `t` | Campi | Significato |
|---|---|---|---|
| S → C | `state` | `me, friends[]` | Stato iniziale dopo la connessione. |
| S → C | `auth-failed` | | Token non valido; il socket si chiude con codice 4001. |
| C → S | `presence` | `status?, psm?, displayName?` | Cambio di stato/profilo; il server avvisa amici (`presence`) e altre schede (`self`). |
| S → C | `presence` / `self` | `friend` / `me` | Profilo pubblico aggiornato. |
| C → S | `invite-create` | `reqId` | → `invite-created { token, expires }`. |
| C → S | `invite-info` | `token, reqId` | → `invite-info { from }` o `error`. |
| C → S | `invite-accept` | `token, reqId` | Crea l'amicizia, cancella l'invito → `invite-accepted`; all'altro `friend-added`. |
| C → S | `friend-remove` | `username` | → `friend-removed` a entrambi. |
| C ↔ S | `signal` | `to` / `from`, `data` | Segnale WebRTC cifrato (max 64 KiB). |
| C → S | `relay` | `to, id, data` | Payload cifrato: messo in coda e consegnato subito se il destinatario è online. Risposta `relay-stored` o `relay-rejected` (coda piena). |
| S → C | `relay-batch` | `items[]` | Uno o più blob in coda (all'accesso e in tempo reale). |
| C → S | `relay-ack` | `ids[]` | Il destinatario conferma: il server **cancella** i blob. |
| C ↔ S | `ping` / `pong` | | Keep-alive applicativo. |

### 5.5 Protocollo WebSocket delle riunioni

Connessione: `wss://host/ws?meet=1[&token=…]`. Il token è facoltativo: senza, l'utente è un ospite anonimo.

| Direzione | `t` | Significato |
|---|---|---|
| S → C | `meet-hello { user }` | Utente Trillo verificato o `null`. |
| Host → S | `meet-open { room }` | Apre la stanza (serve un account). Se lo stesso utente la riapre, la sessione precedente termina (`replaced`). |
| Ospite → S | `meet-knock { room, data }` | Bussa; `data` = nome cifrato con la chiave della stanza. → `meet-waiting { pid }`; all'host `meet-knock { pid, user, data }`. Max 32 richieste per stanza. |
| Host → S | `meet-admit` / `meet-deny` / `meet-kick { pid }` | Ammette, rifiuta o rimuove. |
| C ↔ S | `meet-signal { pid?, data }` | Segnali WebRTC cifrati, inoltrati solo tra host e ospiti **ammessi**. |
| S → C | `meet-ended { reason }` | `host`, `denied`, `kicked`, `replaced`. |
| C → S | `meet-leave` | Uscita volontaria. |

## 6. Client

### 6.1 Moduli e stato

- **`app.js`** tiene lo stato globale `S` (sessione, `LocalStore`, mappa amici, finestre di chat, WebSocket con backoff esponenziale 1 s → 30 s, chiamata corrente, invito in sospeso). I messaggi del server vengono elaborati **in ordine** tramite una catena di promise (`S.serverQueue`).
- Per ogni amico: `{ profile, key, link, frags, outgoing, incoming, unread, lastNudge }`, dove `key` è la chiave AES dell'amicizia e `link` il `PeerLink`.
- **Guardia multi-scheda**: un `BroadcastChannel('trillo-tabs')` mette in pausa la scheda più vecchia.

### 6.2 Archivio locale

| Archivio | Chiave | Contenuto |
|---|---|---|
| IndexedDB `trillo-<utente>`, store `kv` | `session` | `{ token, username, privateKey }` (chiave privata come `CryptoKey` **non esportabile**) |
| | `pins` | Impronte note degli amici `{ fp, verified }` (TOFU) |
| IndexedDB, store `messages` (keyPath `id`, indice `peer_ts`) | id messaggio | `{ id, peer, dir: in/out/sys, ts, type: text/nudge/voice/file/meet/call/system, text?, blob?, status? }` |
| `localStorage` | `trillo.lastUser`, `trillo.host.<room>`, `trillo.guestName`, `trillo.displayName.<utente>` | Ultimo utente, stanze ospitate, nome ospite |
| `sessionStorage` | `trillo.invite` | Invito in sospeso `{ token, fp }` |

### 6.3 PeerLink

```plantuml
@startuml peerlink
!pragma layout smetana
title PeerLink (public/peer.js)
class PeerLink extends EventTarget {
  +polite : bool
  +sid : uuid
  +remoteSid
  +pc : RTCPeerConnection
  +chat : RTCDataChannel (id 0)
  +file : RTCDataChannel (id 1, binario)
  +senders[]
  +isOpen : bool
  --
  +handleSignal(msg)
  +send(str) : bool
  +addMedia(stream)
  +removeMedia()
  +replaceVideo(track)
  +sendFile(transfer, blob, onProgress)
  +close()
  ..eventi..
  open / close / message / chunk
  track / state / stuck
}
note right of PeerLink
  • "Perfect negotiation": il lato
    polite cede in caso di offerte incrociate.
  • polite = mio nome > nome amico.
  • passive: non offre per primo (ospiti riunione).
  • watchdog: 'stuck' se il canale non si apre
    entro 9 s (impolite) / 20 s (polite).
  • ICE failed → restartIce().
  • file: pezzi da 16 KiB con 4 byte di id
    trasferimento, backpressure a 4 MiB.
end note
@enduml
```

## 7. Crittografia

### 7.1 Gerarchia delle chiavi

```plantuml
@startuml chiavi
!pragma layout smetana
title Gerarchia delle chiavi
skinparam rectangle {
  RoundCorner 8
}
rectangle "Password\n(solo nel browser)" as PW
rectangle "authKey\nPBKDF2-SHA256 310k\nsale 'trillo-auth:'+authSalt" as AK
rectangle "wrapKey (AES-GCM)\nPBKDF2-SHA256 310k\nsale 'trillo-wrap:'+salt" as WK
rectangle "Server: scrypt(authKey, hashSalt)" as SH
rectangle "Identità ECDH P-256\n(privata + pubblica)" as ID
rectangle "encPrivateKey\nAES-GCM(wrapKey, JWK privata)\n(salvata sul server)" as EPK
rectangle "Chiave pubblica amico" as PUB
rectangle "Chiave amicizia AES-256-GCM\nHKDF-SHA256(ECDH)\nsalt 'trillo-v1', info 'a|b'" as FK
rectangle "Impronta\nSHA-256(x||y)[0..15]" as FP
rectangle "Numero di sicurezza\nSHA-256(fpA+fpB ordinate)\n→ 6 gruppi da 5 cifre" as SN
rectangle "Segreto nel link riunione\n(dopo #, 18 byte casuali)" as RS
rectangle "Chiave stanza AES-256-GCM\nHKDF salt 'trillo-meet-v1'" as RK

PW --> AK
PW --> WK
AK --> SH : inviata al server
WK --> EPK : cifra
ID --> EPK
ID --> FK : privata
PUB --> FK
ID --> FP
FP --> SN
PUB --> SN
RS --> RK
@enduml
```

### 7.2 Cifratura dei payload

`seal(key, obj, aad)` = AES-256-GCM con IV casuale di 12 byte; formato `base64url(iv).base64url(ciphertext)`. Il campo **AAD** lega il contenuto alla direzione e al contesto, così il server non può rigiocare un blob verso un altro destinatario o in un'altra direzione:

| Uso | Chiave | AAD |
|---|---|---|
| Payload messenger (P2P o relay) | amicizia | `"<mittente>><destinatario>"` |
| Segnali WebRTC messenger | amicizia | `"sig:<mittente>><destinatario>"` |
| Nome di chi bussa | stanza | `"knock:<room>"` |
| Segnali riunione ospite → host | stanza | `"meet:<room>:<pid>>h"` |
| Segnali riunione host → ospite | stanza | `"meet:<room>:h><pid>"` |

Poiché le offerte SDP (che contengono le impronte DTLS) viaggiano cifrate e autenticate, il server non può sostituirle: la connessione DTLS/SRTP diretta è quindi protetta da man-in-the-middle del server.

### 7.3 Registrazione e accesso da un nuovo dispositivo

```plantuml
@startuml seq-registrazione
title Registrazione e accesso
autonumber
actor Utente
participant "Browser" as B
participant "Server" as S
database "server.json" as D

== Registrazione ==
Utente -> B : nome, nome visualizzato, password
B -> B : generateIdentity() (ECDH P-256)
B -> B : authSalt casuale\nauthKey = PBKDF2(password, auth)
B -> B : encPrivateKey = AES-GCM(PBKDF2(password, wrap), JWK privata)
B -> S : POST /api/register {username, displayName,\nauthKey, authSalt, publicKey, encPrivateKey}
S -> S : valida, hashSalt casuale\nauthHash = scrypt(authKey, hashSalt)
S -> D : salva utente
S --> B : {token, user}
B -> B : unwrap → CryptoKey non esportabile
B -> B : IndexedDB: session {token, username, privateKey}

== Accesso da un altro dispositivo ==
Utente -> B : nome, password
B -> S : GET /api/prelogin?username
S --> B : {authSalt}  (fittizio ma stabile se l'utente non esiste)
B -> B : authKey = PBKDF2(password, authSalt)
B -> S : POST /api/login {username, authKey}
S -> S : rate limit IP, confronto a tempo costante
S --> B : {token, user{encPrivateKey, publicKey...}}
B -> B : decifra encPrivateKey con la password
note right of B
  Una password errata non arriva mai a questo
  punto (login 401). Se il server mentisse
  sulla chiave cifrata, la decifratura fallirebbe.
end note
@enduml
```

### 7.4 Amicizia tramite link d'invito

```plantuml
@startuml seq-amicizia
title Amicizia tramite link d'invito monouso
autonumber
actor "Utente A" as UA
participant "Browser A" as A
participant "Server" as S
participant "Browser B" as B
actor "Utente B" as UB

UA -> A : "Aggiungi amico"
A -> S : WS invite-create
S -> S : invites[token] = {from: A, scade +7 gg}
S --> A : invite-created {token}
A -> A : fp = fingerprint(chiave pubblica A)
A --> UA : https://…/#invite=<token>.<fp>
UA -> UB : manda il link (canale esterno)
UB -> B : apre il link
B -> B : salva {token, fp} in sessionStorage,\npulisce l'URL (il # non arriva al server)
opt non collegato
  UB -> B : accede o si registra
end
B -> S : WS invite-info {token}
S --> B : invite-info {from: profilo A + publicKey}
B -> B : fingerprint(publicKey) == fp del link?
alt impronta diversa
  B --> UB : avviso: possibile manomissione\n(nessun pulsante Accetta)
else impronta corretta
  B --> UB : "✓ Impronta verificata" + Accetta
  UB -> B : Accetta
  B -> S : WS invite-accept {token}
  S -> S : delete invites[token] (monouso)\nfriendships += "a|b"
  S --> B : invite-accepted {friend: A}
  S -> A : friend-added {friend: B}
  B -> B : chiave amicizia = HKDF(ECDH(privB, pubA))\npin {fp, verified: true}
  A -> A : chiave amicizia = HKDF(ECDH(privA, pubB))\npin TOFU
end
@enduml
```

## 8. Consegna dei messaggi

### 8.1 Payload applicativi

Tutti i payload sono oggetti JSON con campo `k`, cifrati con `seal` prima di uscire dal browser.

| `k` | Campi | Canale | Note |
|---|---|---|---|
| `msg` | `id, ts, text` | P2P o relay | Testo. |
| `nudge` | `id, ts` | P2P o relay | Trillo. |
| `voice` | `id, ts, mime, data (base64), duration` | P2P o relay | Vocale fino a 2 min. |
| `meet-invite` | `id, ts, url` | P2P o relay | URL validato contro l'origine e il formato. |
| `ack` | `ids[]` | P2P o relay | Conferma di consegna (`✓✓`). |
| `typing` | | P2P | “Sta scrivendo”. |
| `file-offer` | `id, ts, name, size, mime, transfer` | **solo P2P** | Ignorato se arriva via relay. |
| `file-accept` / `file-reject` | `id` | solo P2P | |
| `call` | `action: invite/accept/reject/busy/end, callId, video?` | solo P2P | Segnalazione applicativa della chiamata. |

**Framing sul DataChannel `chat`:** `{"s": sealed}`; se il blob cifrato supera 60 000 caratteri viene diviso in frammenti `{"fr": id, "i": n, "n": tot, "d": parte}` e ricomposto dal ricevente.

**Framing sul DataChannel `file`:** `uint32 transfer` (big endian) + fino a 16 KiB di dati. Il contenuto dei file è protetto da DTLS del canale diretto (la cui autenticità è garantita dai segnali cifrati).

### 8.2 Sequenza P2P, relay e coda offline

```plantuml
@startuml seq-messaggio
title Consegna di un messaggio: diretto, via server, offline
autonumber
participant "Browser A" as A
participant "Server" as S
database "queue[B]" as Q
participant "Browser B" as B

A -> A : salva in IndexedDB (status sending)\nsealed = seal(kAB, {k:'msg',...}, "A>B")

alt canale P2P aperto
  A -> B : DataChannel chat {s: sealed}
  A -> A : status sent ✓
else nessun canale P2P
  A -> S : relay {to:B, id, data: sealed}
  S -> S : areFriends(A,B)? coda < 500?
  S -> Q : push {id, from:A, data, ts}
  S --> A : relay-stored → status queued 🕓
  opt B è online
    S -> B : relay-batch [item]
  end
end

... B offline: il blob resta in coda (max 14 giorni) ...

B -> S : connessione WS (token)
S -> B : state + relay-batch [tutti gli item]
B -> B : open(kAB, sealed, "A>B")\naddMessage (scarta duplicati)
B -> S : relay-ack {ids}
S -> Q : cancella gli item confermati
B -> A : {k:'ack', ids} (P2P o relay)
A -> A : status delivered ✓✓
@enduml
```

## 9. WebRTC

### 9.1 Segnalazione cifrata tra amici

```plantuml
@startuml seq-webrtc
title Collegamento P2P tra amici (perfect negotiation, segnali cifrati)
autonumber
participant "Browser A\n(impolite)" as A
participant "Server" as S
participant "Browser B\n(polite)" as B
participant "STUN/TURN" as T

note over A,B : Entrambi ricevono presence online dell'altro\n→ ensureLink(): new PeerLink + 2 DataChannel negoziati (id 0, 1)
A -> A : negotiationneeded → setLocalDescription(offer)
A -> S : signal {to:B, data: seal(kAB, {description, sid}, "sig:A>B")}
S -> S : areFriends(A,B)?
S -> B : signal {from:A, data}
B -> B : open(...) — se fallisce: scartato
B -> B : sid diverso dal precedente?\n→ ricrea il link (A ha riaperto l'app)
B -> B : setRemoteDescription(offer)\nsetLocalDescription(answer)
B -> S : signal {to:A, data: seal(answer)}
S -> A : signal
A -> A : setRemoteDescription(answer)
A <-> T : candidati ICE (srflx/relay)
B <-> T
A -> S : signal (candidate cifrato)
S -> B
B -> S : signal (candidate cifrato)
S -> A
A <-> B : DTLS handshake (impronte già autenticate nell'SDP)
A <-> B : DataChannel "chat" open → evento open
note over A,B
  Offerte incrociate: B (polite) fa rollback e accetta
  quella di A; A (impolite) ignora quella di B.
  Watchdog: se il canale non si apre il link si chiude
  e si ricrea dopo 3 s se l'amico è ancora online.
end note
@enduml
```

### 9.2 Chiamata 1:1

```plantuml
@startuml seq-chiamata
title Videochiamata 1:1 sopra il PeerLink esistente
autonumber
participant "Browser A" as A
participant "Browser B" as B

A -> A : getUserMedia(audio[, video])
A -> B : DC {k:'call', action:'invite', callId, video}
B -> B : squillo, notifica se nascosta\ntimeout 50 s
alt B risponde
  B -> B : getUserMedia (ripiego solo audio)
  B -> B : link.addMedia(stream)
  B -> A : DC {k:'call', action:'accept'}
  B <-> A : rinegoziazione (offer/answer cifrati via server)
  A -> A : link.addMedia(stream)
  A <-> B : rinegoziazione
  A <-> B : SRTP audio/video diretto
  ... chiamata attiva ...
  A -> B : DC {action:'end'}
  A -> A : removeMedia(), stop tracce
  B -> B : removeMedia(), riga in cronologia
else B rifiuta / è occupato / timeout
  B -> A : {action:'reject' | 'busy'}  (o nessuna risposta: A chiude a 45 s)
end
@enduml
```

### 9.3 Trasferimento file

```plantuml
@startuml seq-file
title Trasferimento file P2P
autonumber
participant "Browser A" as A
participant "Browser B" as B
A -> A : controlli: link aperto, ≤ 500 MB\ntransfer = uint32 casuale
A -> B : chat DC {k:'file-offer', id, name, size, mime, transfer}
B -> B : mostra Accetta / Rifiuta
B -> A : {k:'file-accept', id}
loop finché inviati tutti i byte
  A -> B : file DC [uint32 transfer | 16 KiB]
  note right : se bufferedAmount > 4 MiB\nA attende bufferedamountlow
  B -> B : accumula, avanzamento %
end
B -> B : Blob(chunks) → IndexedDB, anteprima
@enduml
```

## 10. Riunioni

### 10.1 Topologia

La riunione è ospitata nel browser dell'host (topologia a stella): ogni partecipante ha un solo `PeerLink` con l'host, che **ritrasmette** le tracce ricevute da ciascun ospite agli altri con `pc.addTrack(track, src.stream)` e fa da hub per la chat. Nessun server multimediale.

```plantuml
@startuml topologia-riunione
!pragma layout smetana
title Topologia di una riunione (max 8 persone)
node "Host\n(scheda meet.html)" as H
node "Ospite 1" as G1
node "Ospite 2" as G2
node "Ospite 3" as G3
node "Server\n(solo stanza + segnali cifrati)" as S
H <--> G1 : PeerLink\n(media + DC)
H <--> G2 : PeerLink
H <--> G3 : PeerLink
H ..> S : WS meet
G1 ..> S
G2 ..> S
G3 ..> S
note bottom of H
  Upload dell'host ≈ (N−1) × (N−1) flussi:
  per questo il limite è 8 e i video sono
  640×360 a max 24 fps (schermo max 15 fps).
end note
@enduml
```

### 10.2 Ingresso di un partecipante

```plantuml
@startuml seq-riunione
title Creazione della riunione e ingresso di un ospite
autonumber
actor Host as UH
participant "Scheda host\n(meet.js)" as H
participant "Server" as S
participant "Ospite\n(meet.js)" as G
actor Ospite as UG

UH -> H : "Crea riunione" (app.js)
H -> H : room = 16 byte, secret = 18 byte\nURL /meet.html#room.secret\nlocalStorage trillo.host.room = 1
note right : gli amici scelti ricevono l'URL\ncome payload cifrato meet-invite
H -> S : WS /ws?meet=1&token=…
S --> H : meet-hello {user}
H -> S : meet-open {room}
S --> H : meet-opened
UG -> G : apre il link
G -> G : roomKey = HKDF(secret)\n(il # non arriva al server)
G -> S : WS /ws?meet=1[&token]
S --> G : meet-hello {user | null}
G -> S : meet-knock {room, data: seal(roomKey, {name}, "knock:room")}
S --> G : meet-waiting {pid}
S -> H : meet-knock {pid, user, data}
H -> H : open(data) — se fallisce: meet-deny automatico
H --> UH : richiesta in sala d'attesa
UH -> H : Fai entrare
H -> H : < 8 partecipanti?
H -> S : meet-admit {pid}
S -> G : meet-admitted
H -> H : new PeerLink(impolite) + addMedia(locale)
G -> G : new PeerLink(polite, passive)
H -> S : meet-signal {pid, seal(offer, "meet:room:h>pid")}
S -> G : meet-signal
G -> S : meet-signal {seal(answer, "meet:room:pid>h")}
S -> H : meet-signal
H <-> G : DTLS, DataChannel aperto
G -> G : addMedia(locale) e attende rinegoziazione stabile
G -> H : DC {t:'hello', streamId, mic, cam, screen}
H -> G : DC {t:'welcome', pid}
H -> G : forward delle tracce degli altri ospiti
H -> H : forward delle tracce di G agli altri
H -> G : DC {t:'roster', roster[]} (a tutti)
@enduml
```

**Messaggi sul DataChannel delle riunioni** (JSON, protetti da DTLS): `hello`, `welcome`, `roster`, `state {mic, cam, screen}`, `chat {text}` (l'host ridistribuisce `{id, pid, name, text, ts}`), `kicked`, `bye`.

**Scelte dovute a problemi reali di WebRTC:** gli ospiti sono `passive` e aggiungono i propri media e mandano `hello` solo a rinegoziazione conclusa, perché in Chrome un rollback per offerte incrociate con tracce già presenti può bloccare la ricezione video. L'host inizia a inoltrare le tracce di/verso un ospite solo dopo il suo `hello`. Se il collegamento con l'host non si apre entro 30 s l'ospite vede “potrebbe servire un server TURN”.

## 11. Deploy

### 11.1 Sviluppo

```bash
npm install
npm start          # http://localhost:8080 (localhost è contesto sicuro: WebRTC e WebCrypto funzionano)
```

### 11.2 Produzione su Raspberry Pi con nginx 🟡

La configurazione di produzione non è nel repository: questa sezione descrive l'architettura attesa ed è da riallineare a quella effettiva sul Raspberry.

```plantuml
@startuml deploy
!pragma layout smetana
title Deploy su Raspberry Pi
actor "Utenti\n(browser / PWA)" as U
cloud Internet
node "Router di casa\nNAT 443 → Pi" as R
node "Raspberry Pi" as PI {
  component "nginx\nTLS (Let's Encrypt)\nreverse proxy" as NG
  component "node server.js\n(systemd)\n127.0.0.1:8080" as N
  database "data/server.json" as D
  file "log nginx\n(logrotate 30 gg)" as L
}
cloud "STUN pubblico\n(+ TURN opzionale, es. coturn)" as ICE
U --> Internet
Internet --> R : HTTPS / WSS 443
R --> NG
NG --> N : HTTP + Upgrade WebSocket (/ws)
N --> D
NG --> L
U ..> ICE : ICE
@enduml
```

Esempio di blocco nginx (indicativo):

```nginx
server {
    listen 443 ssl http2;
    server_name trillo.example.it;
    ssl_certificate     /etc/letsencrypt/live/trillo.example.it/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/trillo.example.it/privkey.pem;

    client_max_body_size 64k;            # le API accettano al massimo 64 KiB

    location /ws {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 120s;          # il server fa ping ogni 30 s
    }
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

Punti di attenzione:
- **Rate limit dietro proxy:** `server.js` usa `req.socket.remoteAddress`, che dietro nginx è sempre `127.0.0.1`. Il limite di 30 tentativi diventa quindi globale per tutti gli utenti. Andrebbe letto `X-Forwarded-For` quando il server è in ascolto solo su localhost.
- **CSP** è impostata da Node; nginx non deve sovrascriverla.
- **Backup:** `data/server.json` contiene account e chiavi private cifrate; perderlo significa perdere gli account (non le chat, che stanno sui dispositivi).
- **Log:** la pagina legale dichiara log nginx conservati 1 mese (logrotate `rotate 30`, `maxage 31`).

## 12. PWA e notifiche

- `manifest.webmanifest`: `display: standalone`, lingua `it`, icone SVG/192/512.
- `sw.js` (cache `trillo-v2`): pre-carica la shell (HTML, JS, CSS, icone, pagine delle riunioni); strategia **rete prima, cache come riserva**; non mette mai in cache `/api/*` e `/ws`; in mancanza di rete restituisce `index.html`.
- Notifiche: oggi solo `Notification` locale a scheda aperta ma nascosta (messaggi, trilli, chiamate in arrivo).

### 12.1 Notifiche push 🟡

Le notifiche push sono sviluppate in un commit non ancora su `main`; il flusso qui sotto è quello tipico Web Push (VAPID) ed è **da verificare** sul codice quando sarà pubblicato. La pagina legale del branch `note-legali` dichiara già che il server conserva le iscrizioni push e che i servizi push vedono solo quando arriva una notifica, non il testo.

```plantuml
@startuml seq-push
title Notifiche push (indicativo, da allineare al codice)
autonumber
participant "Browser B\n(service worker)" as B
participant "Server Trillo" as S
participant "Servizio push\n(Google/Apple/Mozilla)" as P
participant "Browser A" as A

B -> B : Notification.requestPermission()
B -> P : pushManager.subscribe(chiave VAPID pubblica)
P --> B : subscription {endpoint, keys}
B -> S : registra subscription
note over S : salvata finché non scade\no l'utente la disattiva
... B chiude l'app ...
A -> S : relay {to: B, data cifrato}
S -> S : B offline → coda
S -> P : Web Push (VAPID) senza contenuto in chiaro
P -> B : push
B -> B : sw: showNotification("Nuovo messaggio")
B -> S : all'apertura: WS → relay-batch → decifra
@enduml
```

## 13. Test

| Comando | Cosa verifica |
|---|---|
| `npm run test:e2e` | Due Chrome con camera/microfono finti: registrazione, invito, connessione P2P, messaggi, trillo, file, vocale, videochiamata, coda offline e **assenza di testo in chiaro** nel file del server. |
| `npm run test:meet` | Host, amico invitato dal messenger e ospite senza account: sala d'attesa, ammissione, video inoltrati, chat di gruppo. |

Esecuzione: avviare il server su `PORT=8090` con un `DATA_FILE` temporaneo, poi il test. Variabile `CHROME` per il percorso del browser (default `/usr/bin/google-chrome`).

## 14. Sicurezza: minacce e mitigazioni

| Minaccia | Mitigazione | Rischio residuo |
|---|---|---|
| Server curioso che legge i messaggi | Cifratura E2E AES-GCM con chiavi derivate da ECDH nel browser | Metadati (chi, quando, quanto) |
| Server che sostituisce una chiave pubblica (MITM) | Impronta nel link d'invito, pin TOFU con avviso, numero di sicurezza | Se l'invito viene intercettato e alterato insieme all'impronta |
| Server che si inserisce nella connessione WebRTC | SDP/ICE cifrati e autenticati con la chiave di amicizia o di stanza | Nessuno noto |
| Replay o reindirizzamento di blob | AAD con direzione, id univoci, scarto dei duplicati in IndexedDB | — |
| Furto del database del server | Password mai inviata; authKey protetta con scrypt; chiave privata cifrata con PBKDF2 310k | Attacco a dizionario offline su password deboli |
| Enumerazione utenti | Sale fittizio stabile in `prelogin`, stesso errore per utente/password | Registrazione rivela se un nome è occupato |
| Brute force login | Rate limit per IP | Vedi nota su nginx §11.2 |
| XSS | CSP `script-src 'self'`, nessun `innerHTML` con dati utente (helper `h()` con `textContent`) | — |
| Ospite non invitato in riunione | Segreto nel frammento URL, nome cifrato con la chiave della stanza, sala d'attesa | Chiunque abbia il link può bussare |
| Host di riunione malevolo | — (per progetto l'host vede tutto) | Dichiarato nelle note legali |
| Compromissione della chiave privata | — | Nessuna forward secrecy |

## 15. Debito tecnico e prossimi passi

- **Double Ratchet** (forward secrecy) per i messaggi.
- **TURN** (coturn) per NAT simmetrici e reti aziendali.
- **Persistenza**: da file JSON a SQLite se gli utenti crescono; oggi ogni modifica riscrive l'intero file.
- **Cronologia cifrata a riposo** con una chiave derivata dalla password.
- **Rate limit** basato su `X-Forwarded-For` dietro proxy.
- **Sincronizzazione multi-dispositivo** della cronologia.
- **SFU** opzionale per riunioni più grandi (rinunciando al vincolo “tutto sull'host”).

## 16. Parti non ancora su `main`

| Parte | Dove si trova | Sezioni interessate |
|---|---|---|
| Pagina `legal.html` | branch `note-legali` (`6d8922b`) | analisi funzionale RF-54 |
| PWA con percorsi relativi + notifiche push | commit locale sul PC di Marco, non pushato | §12.1 (indicativo) |
| Configurazione nginx / systemd / logrotate | solo sul Raspberry | §11.2 (esempio) |

Quando queste parti arriveranno su `main`, le sezioni marcate 🟡 vanno aggiornate al codice reale.
