# Trillo Messenger · Analisi tecnica

| | |
|---|---|
| **Versione documentata** | branch `main` al 22 dicembre 2026 (PR 1-8 unite) |
| **Data** | 22 dicembre 2026 |
| **Documento collegato** | [Analisi funzionale](analisi-funzionale.md) |

> I diagrammi sono in PlantUML (blocchi ` ```plantuml `). Vedi [docs/README.md](README.md) per come visualizzarli.

---

## 1. Principi di progetto

1. **Il server sa il meno possibile.** Fa da centralino: autenticazione, presenza, inviti, inoltro di segnali, buste delle chiavi dei gruppi, iscrizioni push e una coda temporanea di blob già cifrati. Non conserva cronologia né contenuti.
2. **Cifratura end-to-end ibrida.** WebCrypto (ECDH P-256, HKDF, AES-256-GCM, PBKDF2) più **ML-KEM-768** (FIPS 203) dalla libreria `@noble/post-quantum`, inclusa nei file dell'app. Una conversazione resta sicura finché regge almeno uno dei due scambi di chiavi.
3. **Peer-to-peer quando possibile.** WebRTC per chat, file, audio e video, con un collegamento per ogni dispositivo dell'amico; il server è il ripiego per chi è offline o in background.
4. **Nessun server multimediale.** Le riunioni sono ospitate nel browser dell'host (scelta esplicita del gestore).
5. **Niente build per il client.** JavaScript “vanilla” a moduli ES; l'unico file generato è `public/vendor/noble-pq.js` (`npm run build:vendor`, esbuild).
6. **Due server intercambiabili.** In produzione gira il server **Rust** (`server-rs/`, eseguibile unico con il client incluso); `server.js` (Node) resta come riserva. Stesso protocollo, stesse API, stesso file dati.

## 2. Architettura logica

```plantuml
@startuml componenti
!pragma layout smetana
skinparam componentStyle rectangle
title Architettura logica

package "Browser utente (PWA)" {
  [index.html + app.js\nmessenger, gruppi, ricerca] as APP
  [meet.html + meet.js\n+ whiteboard.js\nriunioni] as MEET
  [crypto.js\nWebCrypto + ML-KEM] as CRY
  [vendor/noble-pq.js\nML-KEM-768] as PQ
  [peer.js\nPeerLink (WebRTC)] as PEER
  [db.js\nLocalStore + ricerca] as DB
  [sounds.js / wakelock.js] as UX
  [sw.js\nService Worker\ncache + push] as SW
  database "IndexedDB\ntrillo-<utente>" as IDB
}

node "Server (Rust in produzione,\nNode come riserva)" as SRV {
  [HTTP: file statici\n+ API REST] as HTTP
  [WebSocket /ws\nmessenger] as WSM
  [WebSocket /ws?meet=1\nriunioni] as WSR
  [Web Push\n(VAPID)] as PUSHS
  database "data/server.json" as JSON
  collections "stanze riunioni\n(memoria)" as ROOMS
}

cloud "Servizi push\nGoogle / Apple / Mozilla" as PUSH
cloud "STUN / TURN" as ICE
node "Browser amici /\naltri dispositivi /\npartecipanti" as BB

APP --> CRY
MEET --> CRY
CRY --> PQ
APP --> PEER
MEET --> PEER
APP --> DB
DB --> IDB
APP --> UX
MEET --> UX
SW ..> HTTP : cache della shell

APP --> HTTP : HTTPS (register, login,\npq-upgrade, config, push-key)
APP <--> WSM : WSS (presenza, inviti, segnali,\nrelay, gruppi, push-subscribe)
MEET <--> WSR : WSS (sala d'attesa,\nsegnali cifrati)
HTTP --> JSON
WSM --> JSON
WSR --> ROOMS
WSM --> PUSHS
PUSHS --> PUSH
PUSH --> SW : notifica
PEER <..> BB : WebRTC DTLS/SRTP\n(DataChannel + media)
PEER ..> ICE
@enduml
```

## 3. Struttura del repository

| Percorso | Righe | Contenuto |
|---|---:|---|
| `server-rs/` | ~1.900 | Server **Rust** (axum + tokio): `main.rs` avvio e salvataggi, `http.rs` file e API, `ws.rs` connessioni, `core.rs` regole del messenger, `meet.rs` stanze, `push.rs` Web Push, `store.rs` file dati, `util.rs`. Il client è incluso nell'eseguibile (`rust-embed`). |
| `server.js` | 843 | Server **Node** equivalente (`ws`, `web-push`), tenuto come riserva e come riferimento per i test di protocollo. |
| `public/app.js` | 2.734 | Messenger: accesso, connessione, amici, PQ, collegamenti P2P per dispositivo, chat, file, vocali, chiamate, gruppi, reazioni, ricerca, riunioni, background e push. |
| `public/crypto.js` | 262 | Primitive crittografiche: derivazioni, identità, ML-KEM, chiavi di amicizia classiche e ibride, `seal`/`open`, gruppi, impronte, chiave stanza. |
| `public/vendor/noble-pq.js` | 1.138 | ML-KEM-768 da `@noble/post-quantum` 0.7.1, impacchettato con esbuild. |
| `public/peer.js` | 158 | Classe `PeerLink`: `RTCPeerConnection` con “perfect negotiation”, due DataChannel negoziati, file a pezzi, watchdog. |
| `public/db.js` | 124 | `LocalStore` su IndexedDB e ricerca locale normalizzata. |
| `public/meet.js`, `meet.html`, `meet.css`, `whiteboard.js` | 1.192 / 126 / 99 / 206 | Riunioni: host e partecipanti, inoltro selettivo, mano alzata, lavagna, schermo. |
| `public/sw.js` | 95 | Service worker: cache della shell, notifiche push, apertura della chat dalla notifica. |
| `public/legal.html` | 96 | Note legali e informativa privacy. |
| `public/wakelock.js`, `sounds.js` | 29 / 57 | Schermo acceso in chiamata, suoni sintetizzati. |
| `scripts/` | | `build-vendor.js`, `build-rust.sh` (eseguibili per Raspberry 64/32 bit e PC), `installa-rust.sh` (installazione sul Raspberry con ritorno automatico a Node). |
| `tests/` | | Test end-to-end Playwright, test di protocollo Node↔Rust (`protocol.golden.json`), migrazione dati, PQ, limite accessi. |

## 4. Stack e dipendenze

| Livello | Tecnologia |
|---|---|
| Server di produzione | Rust 2021: `axum` 0.8, `tokio`, `serde_json`, `p256`, `aes-gcm`, `hkdf`, `scrypt`, `reqwest` (rustls), `rust-embed`. Eseguibile statico musl, circa 5 MB. |
| Server di riserva | Node.js ≥ 18 con `ws` e `web-push` |
| Client | HTML + CSS + JavaScript ES modules, nessun framework |
| Crittografia client | WebCrypto + `@noble/post-quantum` (ML-KEM-768) |
| Comunicazione P2P | WebRTC (`RTCPeerConnection`, `RTCDataChannel`, `getUserMedia`, `getDisplayMedia`, `getStats`) |
| Archivio client | IndexedDB, `localStorage`, `sessionStorage` |
| PWA | Web App Manifest, Service Worker, Push API, Notifications API, Badging API, Screen Wake Lock API |
| Test | `playwright-core` + Chrome di sistema, `node --test`, `cargo test` |

## 5. Server

### 5.1 Due implementazioni, un protocollo

| | Rust (`server-rs/`) | Node (`server.js`) |
|---|---|---|
| Ruolo | **produzione** sul Raspberry dal 22/12/2026 | riserva (`installa-rust.sh --torna-a-node`) |
| Client | incluso nell'eseguibile; `PUBLIC_DIR` lo legge da una cartella | letto da `public/` |
| File dati rovinato | non parte (protegge i dati) | riparte da vuoto |
| Spegnimento | salva le ultime modifiche (SIGTERM / Ctrl+C) | salvataggio con ritardo di 200 ms |
| scrypt | limitato a pochi calcoli insieme (16 MB e molta CPU ciascuno) | sincrono |
| Web Push | implementato in casa (RFC 8291 `aes128gcm` + RFC 8292 VAPID ES256) | libreria `web-push` |

La compatibilità è verificata da `npm run test:protocol` (stessa sequenza di richieste a entrambi i server, confronto con `tests/protocol.golden.json`) e `npm run test:migration` (Node → Rust → Node sullo stesso file dati). Ogni modifica al protocollo va fatta in tutti e due i server, rigenerando il file golden.

Nel server Rust tutto lo stato sta in un `Core` dietro un solo lock: ogni messaggio viene gestito per intero prima del successivo, come nel ciclo di eventi di Node. Al rilascio del lock partono salvataggio (raggruppato) e invii push.

### 5.2 Configurazione

| Variabile | Default | Uso |
|---|---|---|
| `PORT` | `8080` | Porta HTTP e WebSocket (`/ws`). In produzione 8092. |
| `HOST` | `::` e `0.0.0.0` | Solo Rust: indirizzo di ascolto. |
| `DATA_FILE` | `data/server.json` | File di persistenza. |
| `TRUST_PROXY` | `127.0.0.1,::1` | Proxy da cui accettare `X-Real-IP` / `X-Forwarded-For` per il limite di accesso. |
| `ICE_SERVERS` | STUN pubblico Google | JSON con server STUN/TURN restituito da `/api/config`. |
| `VAPID_SUBJECT` | URL del repository | Contatto inviato ai servizi push. |
| `PUBLIC_DIR` | client incluso | Solo Rust: cartella da cui servire il client. |

Costanti: sessioni 30 giorni, inviti 7 giorni, coda offline 14 giorni e max 500 elementi per utente, payload WebSocket max 4 MiB, segnali max 64 KiB, body HTTP max 64 KiB, max 10 iscrizioni push per utente, gruppi da 2 a 50 membri e max 100 per proprietario, ultime 5 epoche di buste conservate, ping WebSocket ogni 30 s, pulizia delle scadenze ogni ora.

### 5.3 Modello dati del server

Tutto lo stato persistente sta in un unico JSON (scrittura atomica su file temporaneo + `rename`). Il server Rust conserva anche i campi che non conosce.

```plantuml
@startuml modello-dati
!pragma layout smetana
hide circle
skinparam linetype ortho
title Modello dati persistente (data/server.json)

entity "users[username]" as U {
  displayName
  authSalt  <<sale PBKDF2 lato client>>
  hashSalt  <<sale scrypt>>
  authHash  <<scrypt(authKey)>>
  publicKey : JWK P-256
  pqPublicKey : ML-KEM-768 (base64url)
  encPrivateKey : {salt, iv, data}
  psm
  created
}
entity "sessions[token]" as S {
  username
  expires
}
entity "friendships[]" as F {
  "a|b"  <<coppia ordinata>>
}
entity "invites[token]" as I {
  from
  expires
}
entity "pqCts[da>a]" as K {
  blob sigillato con la chiave classica
}
entity "groups[gid]" as GR {
  owner
  members[]
  epoch
  env[epoca][membro] : busta cifrata
  rekey : bool
  created
}
entity "queue[destinatario][]" as Q {
  id
  from
  gid?  <<solo messaggi di gruppo>>
  data : blob cifrato
  ts
}
entity "push[username][]" as P {
  endpoint
  keys {p256dh, auth}
}
entity "vapid / secret" as X {
  chiavi VAPID
  segreto per sali fittizi
}

U ||--o{ S
U }o--o{ F
U ||--o{ I : crea
U ||--o{ K : incapsula
U ||--o{ GR : possiede
U }o--o{ GR : membro
U ||--o{ Q : riceve
U ||--o{ P : dispositivi
@enduml
```

Stato **solo in memoria**: utenti online (socket, stato, flag `hidden`/`bg` per socket), stanze delle riunioni, tentativi di accesso, ultimo invio push per coppia e tipo.

### 5.4 API HTTP

Tutti i percorsi sono relativi alla base dell'app (es. `/trillo/api/...` dietro nginx).

| Metodo e percorso | Input | Output | Note |
|---|---|---|---|
| `GET api/prelogin?username=` | | `{ authSalt }` | Per utenti inesistenti un sale **fittizio ma stabile** (HMAC con un segreto del server). |
| `GET api/config` | | `{ iceServers }` | |
| `GET api/push-key` | | `{ key }` | Chiave VAPID pubblica. |
| `POST api/register` | `username, displayName, authKey, authSalt, publicKey, pqPublicKey?, encPrivateKey` | `{ token, user }` | Valida JWK P-256 senza parte privata e chiave ML-KEM (1579 caratteri base64url). |
| `POST api/login` | `username, authKey` | `{ token, user }` | Max 30 tentativi / 15 min per IP del client; confronto a tempo costante. |
| `POST api/pq-upgrade` | `token, pqPublicKey, encPrivateKey` | `{ ok }` | Una volta sola per account: aggiunge la chiave ML-KEM e il nuovo contenitore cifrato. |
| `POST api/logout` | `token` | `{ ok }` | |
| `GET *` | | file del client | Protezione da path traversal, `Cache-Control: no-cache`. |

**IP del client** (limite di accesso): se la connessione arriva da un proxy fidato (`TRUST_PROXY`, di default solo localhost) si usa `X-Real-IP`, altrimenti l'**ultimo** indirizzo di `X-Forwarded-For`, altrimenti l'indirizzo del socket.

**Intestazioni di sicurezza** su ogni risposta: CSP `default-src 'self'; script-src 'self'; connect-src 'self' blob: ws: wss:; frame-ancestors 'none'; …`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Permissions-Policy: camera=(self), microphone=(self)`.

### 5.5 Protocollo WebSocket del messenger

Connessione `wss://…/ws?token=<sessione>`, messaggi JSON con campo `t`. Un utente può avere più socket (dispositivi o finestre): ciò che è diretto a lui va a **tutti** i suoi socket, nell'ordine di arrivo.

| Direzione | `t` | Campi | Significato |
|---|---|---|---|
| S → C | `state` | `me, friends[], groups[]` | Stato iniziale; poi `relay-batch` con la coda. |
| S → C | `auth-failed` | | Token non valido (chiusura 4001). |
| C → S | `presence` | `status?, psm?, displayName?` | Cambio di stato/profilo → `presence` agli amici, `self` agli altri socket. |
| C → S | `visibility` | `hidden, bg` | Pagina nascosta / app in background: decide push e stato “in background”. |
| C → S | `invite-create` / `invite-info` / `invite-accept` | `token?, reqId` | Inviti monouso → `invite-created`, `invite-info`, `invite-accepted` + `friend-added`. |
| C → S | `friend-remove` | `username` | → `friend-removed`; cancella i segreti PQ della coppia e toglie dai gruppi. |
| C → S | `pq-ct` | `to, data` | Deposita (una sola volta) il segreto ML-KEM sigillato verso un amico → inoltrato come `pq-ct`. |
| C ↔ S | `signal` | `to` / `from`, `data` | Segnale WebRTC cifrato (max 64 KiB), a tutti i socket del destinatario. |
| C → S | `relay` | `to, id, data, notify?` | Blob cifrato in coda → `relay-batch` al destinatario, `relay-stored` o `relay-rejected` al mittente; con `notify` il server manda una push se il destinatario non ha l'app davanti. |
| C → S | `relay-ack` | `ids[]` | Il destinatario conferma: il server cancella i blob. |
| C → S | `notify` | `to, kind` | Solo push (per messaggi già consegnati in P2P a un amico che però non guarda l'app). |
| C → S | `ring` | `to, video, reqId` | Fa squillare con push urgente un amico in background → `ring-result { pushed }`. |
| C → S | `push-subscribe` / `push-unsubscribe` | `sub` / `endpoint` | Iscrizione Web Push del dispositivo. |
| C → S | `group-create` / `group-update` | `gid, epoch, members[], env{}, reqId` | Solo il proprietario; `epoch` deve essere 1 o quella attuale + 1 → `group-done`, `group` ai membri, `group-removed` agli esclusi. |
| C → S | `group-leave` | `gid` | Uscita (o chiusura se è il proprietario) → `group-removed`, gruppo segnato `rekey`. |
| C → S | `group-relay` | `gid, id, data, notify?` | Messaggio di gruppo: una copia in coda per ogni altro membro (`relay-batch` con `gid`) → `group-stored { id, full }`; con `notify` (`msg` o `voice`) push ai membri che non hanno l'app davanti. |
| C ↔ S | `ping` / `pong` | | Verifica del socket al ritorno in primo piano. |

### 5.6 Protocollo WebSocket delle riunioni

Connessione `wss://…/ws?meet=1[&token=…]` (il token è facoltativo: senza, si entra come ospite).

| Direzione | `t` | Significato |
|---|---|---|
| S → C | `meet-hello { user }` | Utente Trillo verificato o `null`. |
| Host → S | `meet-open { room }` | Apre la stanza (serve un account); se lo stesso utente la riapre, la sessione precedente termina (`replaced`). |
| Ospite → S | `meet-knock { room, data }` | Bussa con il nome cifrato con la chiave della stanza → `meet-waiting { pid }`; all'host `meet-knock { pid, user, data }`. Max 32 richieste per stanza. |
| Host → S | `meet-admit` / `meet-deny` / `meet-kick { pid }` | Ammette, rifiuta, rimuove. |
| C ↔ S | `meet-signal { pid?, data }` | Segnali WebRTC cifrati, solo tra host e ospiti ammessi. |
| S → C | `meet-ended { reason }` | `host`, `denied`, `kicked`, `replaced`. |
| C → S | `meet-leave` | Uscita volontaria. |

Il limite di 12 persone è applicato dall'host, non dal server.

### 5.7 Notifiche push lato server

`pushIfAway(to, from, kind)` invia una Web Push solo se:
- `kind` è uno tra `msg`, `nudge`, `voice`, `meet`, `call`, `video`;
- **nessun socket** del destinatario ha la pagina visibile;
- il destinatario ha almeno un'iscrizione;
- per i tipi non urgenti, non è partita un'altra push per la stessa coppia e tipo negli ultimi 2 s.

Contenuto (cifrato per il browser): `{ kind, from, name, ts }`, **mai il testo**. Chiamate, videochiamate e trilli partono con `Urgency: high` e TTL 60 s, gli altri `normal` e TTL 24 h; i messaggi usano un `Topic` per mittente, così una nuova notifica sostituisce la precedente. Le iscrizioni che il servizio push dà per scadute (404/410) vengono cancellate. Per i messaggi di gruppo il contenuto ha in più `group` (id del gruppo) e `to` (destinatario), e `Topic` e limite anti-raffica sono per gruppo; il nome del gruppo non c'è, perché il server non lo conosce.

## 6. Client

### 6.1 Moduli e stato

- **`app.js`** tiene lo stato globale `S`: sessione (`token, username, privateKey, pqSeed`), `LocalStore`, amici, gruppi, finestre di chat, WebSocket con backoff 1 → 30 s, chiamata corrente, flag `bg`. I messaggi del server sono elaborati **in ordine** in una catena di promise.
- Per ogni amico: `profile`, `key` (classica), `key2` (ibrida), stato PQ, `links` (mappa dispositivo → `PeerLink`), `devices` conosciuti, tentativi, trasferimenti in corso, coda ordinata dei segnali in uscita.
- Per ogni gruppo: `view` dal server, chiavi per epoca, membri per epoca (dalle buste), nome, flag PQ.
- `DEVICE = crypto.randomUUID()` identifica la scheda corrente nei segnali; massimo 8 collegamenti per amico.
- **Guardia multi-scheda** con `BroadcastChannel('trillo-tabs')`.
- **`BASE`** = cartella dell'app: tutte le richieste usano percorsi relativi, quindi l'app funziona anche in `/trillo/`.

### 6.2 Archivio locale

| Archivio | Chiave | Contenuto |
|---|---|---|
| IndexedDB `trillo-<utente>`, store `kv` | `session` | `{ token, username, privateKey (CryptoKey non esportabile), pqSeed }` |
| | `pins` | Impronte note degli amici `{ fp, verified, pq }`: `pq` = l'amico ha già usato la chiave ibrida, i messaggi classici sono rifiutati |
| | `convNames` | Nomi delle conversazioni (anche dei gruppi) per la ricerca |
| | `gpending` | Messaggi di gruppo arrivati prima della loro chiave (max 300, ancora cifrati) |
| store `messages` (keyPath `id`, indice `peer_ts`) | id | `{ id, peer ('utente' o 'g:<gid>'), dir, from?, fromName?, ts, type, text?, blob?, status?, reactions? }` |
| `localStorage` | `trillo.lastUser`, `trillo.host.<room>`, `trillo.guestName`, `trillo.displayName.<utente>` | |
| `sessionStorage` | `trillo.invite` | Invito in sospeso |

**Ricerca** (`LocalStore.search`): scorre i messaggi, normalizza testo, nomi dei file, link e nome del mittente (minuscolo, NFD senza accenti) e richiede che ci siano tutti i termini; filtri per tipo e conversazione.

### 6.3 PeerLink

```plantuml
@startuml peerlink
!pragma layout smetana
title PeerLink (public/peer.js)
class PeerLink {
  +polite : bool
  +sid : uuid
  +remoteSid
  +device  <<dispositivo dell'amico>>
  +pc : RTCPeerConnection
  +chat : RTCDataChannel id 0
  +file : RTCDataChannel id 1
  +senders[]
  +isOpen : bool
  --
  +handleSignal(msg)
  +send(str)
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
  • "Perfect negotiation": il lato polite
    cede in caso di offerte incrociate.
  • passive: non fa la prima offerta.
    Messenger: offre sempre l'utente col nome
    minore; riunioni: offre l'host.
  • watchdog 'stuck' se il canale non si apre
    entro 9 s (impolite) / 20 s (polite).
  • ICE failed → restartIce().
  • file: pezzi da 16 KiB + 4 byte di id,
    backpressure a 4 MiB.
end note
@enduml
```

### 6.4 Collegamenti per dispositivo

Il server inoltra ogni `signal` a tutti i socket dell'amico, quindi i segnali (cifrati) portano `dev` (dispositivo mittente), `to` (dispositivo destinatario) e `toSid` (sessione del `PeerLink` destinatario). Un collegamento nasce **solo in risposta a un segnale ricevuto**: verso un dispositivo che non risponde più non si riprova all'infinito.

```plantuml
@startuml seq-dispositivi
title Collegamenti P2P con un amico che ha due dispositivi
autonumber
participant "A (offre: nome minore)\ndispositivo a1" as A
participant "Server" as S
participant "B telefono\nb1" as B1
participant "B PC\nb2" as B2

note over A,B2 : A riceve presence "B online" (non in background)
A -> S : signal {hello, have:[], dev:a1} (cifrato)
S -> B1 : signal
S -> B2 : signal
B1 -> B1 : non offre: risponde con il suo hello
B1 -> S : signal {hello, dev:b1, to:a1}
B2 -> S : signal {hello, dev:b2, to:a1}
S -> A
A -> A : createLink(b1), createLink(b2)
A -> S : signal {offer, dev:a1, to:b1}
A -> S : signal {offer, dev:a1, to:b2}
S -> B1 : (B2 scarta: to ≠ b2)
S -> B2 : (B1 scarta: to ≠ b1)
B1 -> S : signal {answer, to:a1, toSid}
B2 -> S : signal {answer, to:a1, toSid}
S -> A
A <-> B1 : DTLS + DataChannel
A <-> B2 : DTLS + DataChannel
note over A
  sendPayload() scrive su tutti i link aperti;
  se un dispositivo noto non è collegato
  aggiunge anche una copia via server.
  Collegamento perso → nuovo hello a quel
  dispositivo dopo 3, 6, 12 … s (max ~3 min).
end note
@enduml
```

### 6.5 Ciclo di vita sul telefono

```plantuml
@startuml stati-app
!pragma layout smetana
title Stati dell'app (lato client)
[*] --> Visibile
Visibile --> Nascosta : visibilitychange\n(visibility hidden)
Nascosta --> Visibile : torna in primo piano\n(ping di verifica, clearAppBadge)
Nascosta --> Background : telefono, 15 s,\nnessuna chiamata o file in corso
Background --> Visibile : ritorno: visibility bg=false,\nhello a tutti gli amici,\nverifica o riapertura del WebSocket
Background : P2P chiuso\nbg=true al server\namici via relay + push
Nascosta : push solo se nessun\nsocket dell'utente è visibile
@enduml
```

## 7. Crittografia

### 7.1 Gerarchia delle chiavi

```plantuml
@startuml chiavi
!pragma layout smetana
title Gerarchia delle chiavi
rectangle "Password\n(solo nel browser)" as PW
rectangle "authKey\nPBKDF2-SHA256 310k\n'trillo-auth:'+authSalt" as AK
rectangle "wrapKey AES-GCM\nPBKDF2-SHA256 310k\n'trillo-wrap:'+salt" as WK
rectangle "Server: scrypt(authKey, hashSalt)" as SH
rectangle "Identità ECDH P-256" as ID
rectangle "Seme ML-KEM 64 byte\n→ coppia ML-KEM-768" as SEED
rectangle "encPrivateKey (sul server)\nAES-GCM(wrapKey,\n{v:2, ec: JWK, pq: seme})" as EPK
rectangle "Chiave amicizia v1\nHKDF(ECDH)\n'trillo-v1', info 'a|b'" as FK1
rectangle "Segreti ML-KEM\nA→B e B→A\n(incapsulamento deterministico)" as SS
rectangle "Chiave amicizia v2 (ibrida)\nHKDF(ECDH ‖ ss_minore ‖ ss_maggiore)\n'trillo-v2-hybrid-p256-mlkem768'" as FK2
rectangle "Chiave di gruppo per epoca\nAES-256 casuale" as GK
rectangle "Chiave 'self'\n(buste per i propri dispositivi)" as SK
rectangle "Impronta e\nnumero di sicurezza" as FP
rectangle "Segreto nel link riunione\n→ HKDF 'trillo-meet-v1'" as RK

PW --> AK
PW --> WK
AK --> SH : al server
WK --> EPK : cifra
ID --> EPK
SEED --> EPK
ID --> FK1
FK1 --> SS : sigilla i ciphertext\nsul server
SEED --> SS
ID --> FK2
SS --> FK2
FK2 --> GK : sigilla le buste
SK --> GK : busta per sé
ID --> SK
SEED --> SK
ID --> FP
@enduml
```

### 7.2 Formati sigillati e dati autenticati

| Formato | Chiave | Dati autenticati (AAD) | Uso |
|---|---|---|---|
| `iv.ct` | amicizia v1 | `A>B` | Payload (finché la v2 non è pronta) |
| `2.iv.ct` | amicizia v2 ibrida | `v2|A>B` | Payload |
| `iv.ct` / `2.iv.ct` | v1 / v2 | `sig:A>B` | Segnali WebRTC |
| `iv.ct` | v1 | `pq:A>B` | Segreto ML-KEM depositato sul server |
| `iv.ct` / `2.iv.ct` | amicizia o self | `gk:<gid>:<epoca>:<proprietario>><membro>` | Busta della chiave di gruppo |
| `g<epoca>.iv.ct` | chiave di gruppo | `grp|<gid>|<epoca>|<mittente>` | Messaggi di gruppo |
| `iv.ct` | stanza | `knock:<room>`, `meet:<room>:<pid>>h`, `meet:<room>:h><pid>` | Riunioni |

AES-256-GCM con IV casuale di 12 byte. La versione entra nell'AAD, quindi un blob v2 non può essere spacciato per v1. Dopo il primo blob v2 ricevuto da un amico (`pins[..].pq`), i blob v1 di quell'amico sono rifiutati.

Poiché le offerte SDP (con le impronte DTLS) viaggiano cifrate e autenticate, il server non può sostituirle: le connessioni DTLS/SRTP dirette sono protette da un server che volesse mettersi in mezzo.

### 7.3 Registrazione, accesso e aggiornamento post-quantistico

```plantuml
@startuml seq-registrazione
title Registrazione, accesso e aggiornamento PQ
autonumber
actor Utente
participant "Browser" as B
participant "Server" as S

== Registrazione ==
Utente -> B : nome, nome visualizzato, password
B -> B : identità ECDH P-256 + seme ML-KEM\nauthKey = PBKDF2(password, auth)
B -> B : encPrivateKey = AES-GCM(PBKDF2(password, wrap),\n{v:2, ec, pq})
B -> S : POST api/register {…, publicKey, pqPublicKey, encPrivateKey}
S -> S : authHash = scrypt(authKey, hashSalt)
S --> B : {token, user}
B -> B : IndexedDB: session {token, privateKey, pqSeed}

== Accesso (anche da un dispositivo nuovo) ==
Utente -> B : nome, password
B -> S : GET api/prelogin
S --> B : {authSalt}
B -> S : POST api/login {username, authKey}
S -> S : limite per IP, confronto a tempo costante
S --> B : {token, user{encPrivateKey, …}}
B -> B : decifra il contenitore con la password
alt contenitore vecchio (solo JWK, senza seme)
  B -> B : nuovo seme ML-KEM,\nricifra {v:2, ec, pq}
  B -> S : POST api/pq-upgrade {token, pqPublicKey, encPrivateKey}
  S -> S : salva, presence agli amici\n(vedono la nuova chiave ML-KEM)
end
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
A -> S : invite-create
S --> A : invite-created {token} (scade tra 7 giorni)
A --> UA : …/#invite=<token>.<impronta A>
UA -> UB : manda il link (canale esterno)
UB -> B : apre il link
B -> B : salva {token, fp}, pulisce l'URL\n(il # non arriva al server)
opt non collegato
  UB -> B : accede o si registra
end
B -> S : invite-info {token}
S --> B : profilo di A (publicKey, pqPublicKey)
B -> B : impronta(publicKey) == fp?
alt impronta diversa
  B --> UB : avviso di manomissione, niente Accetta
else impronta corretta
  UB -> B : Accetta
  B -> S : invite-accept {token}
  S -> S : cancella l'invito, friendships += "a|b"
  S --> B : invite-accepted {A}
  S -> A : friend-added {B}
  B -> B : chiave v1 = HKDF(ECDH)\npin {fp, verified: true}
  A -> A : chiave v1, pin TOFU
  note over A,B : segue lo scambio post-quantistico (§7.5)
end
@enduml
```

### 7.5 Scambio post-quantistico per un'amicizia

```plantuml
@startuml seq-pq
title Passaggio di un'amicizia alla chiave ibrida
autonumber
participant "Browser A" as A
participant "Server" as S
participant "Browser B" as B

A -> A : (ctAB, ssAB) = ML-KEM.Encaps(pqPub B,\ncasualità = HKDF(seme A, "A>B"))
note right of A : deterministico: ogni dispositivo\ndi A ricalcola lo stesso segreto
A -> S : pq-ct {to: B, data: seal(v1, {ct, to: id(pqPub B), from: id(pqPub A)}, "pq:A>B")}
S -> S : pqCts["A>B"] = data (una volta sola)
S -> B : pq-ct {from: A, data}
B -> B : stesso procedimento verso A\n→ pqCts["B>A"]
B -> S : pq-ct {to: A, …}
S -> A : pq-ct {from: B, …}
A -> A : apre con v1, controlla gli id delle chiavi,\nssBA = Decaps(seme A, ctBA)
A -> A : key2 = HKDF(ECDH ‖ ssAB ‖ ssBA)
B -> B : key2 (stessi segreti, stesso ordine)
A -> B : primo payload "2.iv.ct"
B -> B : pins[A].pq = true\n→ da ora rifiuta i blob v1 di A
note over A,B
  I segreti sono sigillati con la chiave classica: il server
  non può sostituire le chiavi ML-KEM senza essere scoperto.
  Un dispositivo nuovo ritrova pqCt nel profilo dell'amico.
end note
@enduml
```

### 7.6 Gruppi

```plantuml
@startuml seq-gruppo
title Creazione di un gruppo e invio di un messaggio
autonumber
participant "Proprietario O" as O
participant "Server" as S
participant "Membro M1\n(amico di O)" as M1
participant "Membro M2\n(non amico di M1)" as M2

O -> O : gid casuale, epoca 1,\nchiave AES-256 casuale
O -> O : busta per M1 e M2 = sealFor(amicizia,\n{group-key, gid, epoca, owner, key, name, members},\n"gk:gid:1:O>Mi")
O -> O : busta per sé = seal(chiave self, …)
O -> S : group-create {gid, epoch:1, members, env}
S -> S : O amico di tutti? 2..50 membri?\nsalva (il nome non c'è: è nelle buste)
S -> M1 : group {owner, epoch, members, env: solo la sua busta}
S -> M2 : group {…}
S --> O : group-done
M1 -> M1 : apre la busta con la chiave dell'amicizia con O\ncontrolla che sia nei members
M2 -> M2 : idem
== messaggio ==
M2 -> M2 : data = "g1.iv.ct"\nAAD "grp|gid|1|M2"
M2 -> S : group-relay {gid, id, data}
S -> S : M2 è membro? una copia in coda\nper ogni altro membro (con gid)
S -> M1 : relay-batch [{from: M2, gid, data}]
S -> O : relay-batch […]
S --> M2 : group-stored {id, full}
M1 -> M1 : apre con la chiave dell'epoca 1;\naccetta solo se M2 è tra i members\nscritti da O nella busta
M1 -> S : relay-ack
@enduml
```

Ogni modifica (`group-update`) porta l'epoca successiva e buste nuove; il server conserva le buste delle ultime 5 epoche per i messaggi ancora in coda. Se un membro esce da solo (`group-leave`) il server lo toglie subito, segna `rekey` e il proprietario, quando riceve lo stato del gruppo, pubblica in automatico l'epoca successiva. Un messaggio arrivato prima della sua busta resta in `gpending` (cifrato) finché la chiave non arriva.

## 8. Consegna dei messaggi

### 8.1 Payload delle conversazioni a due

Oggetti JSON con campo `k`, sigillati con `sealFor` (v2 se disponibile).

| `k` | Campi | Canale | Push |
|---|---|---|---|
| `msg` | `id, ts, text` | P2P e/o relay | `msg` |
| `nudge` | `id, ts` | P2P e/o relay | `nudge` |
| `voice` | `id, ts, mime, data, duration` | P2P e/o relay | `voice` |
| `meet-invite` | `id, ts, url` | P2P e/o relay | `meet` |
| `react` | `ref, emoji, on, ts` | P2P e/o relay | |
| `del` | `id, ref` | P2P **e** relay | Cancella il messaggio `ref`. Chi riceve la applica solo se `ref` è un messaggio in entrata, della stessa conversazione, scritto da chi la manda. Il record diventa un segnaposto senza contenuto; se arriva prima del messaggio, il segnaposto lo farà scartare. Chi la manda la conserva in `kv` (`del:<id>`) fino a `relay-stored` / `group-stored`. |
| `ack` | `ids[]` | P2P e/o relay | |
| `typing` | | solo P2P | |
| `file-offer` / `file-accept` / `file-reject` | `id, …, transfer` | solo P2P | |
| `call` | `action: invite/accept/reject/busy/end/taken, callId, video?` | solo P2P (su un link preciso dopo la risposta) | `call` / `video` via `notify` o `ring` |

Nei gruppi (`g<epoca>.iv.ct`) i tipi sono `msg`, `voice`, `file` (max 2 MB, contenuto in base64), `react` e `del`.

**Framing sul DataChannel `chat`:** `{"s": sealed}`, oppure frammenti `{"fr", "i", "n", "d"}` sopra i 60 000 caratteri. **DataChannel `file`:** `uint32 transfer` + fino a 16 KiB.

### 8.2 Diretto, via server, offline

```plantuml
@startuml seq-messaggio
title Consegna di un messaggio a un amico con più dispositivi
autonumber
participant "Browser A" as A
participant "Server" as S
database "queue[B]" as Q
participant "B dispositivi\ncollegati" as B
participant "Servizio push" as P

A -> A : salva (sending), sealed = sealFor(B, {k:'msg',…})
alt tutti i dispositivi noti di B collegati in P2P
  A -> B : DataChannel {s: sealed} su ogni link
  A -> S : notify {to: B, kind: msg}
  S -> P : push se nessun socket di B è visibile
else qualcuno non collegato, B offline o in background
  A -> B : copia P2P ai dispositivi collegati (se ce ne sono)
  A -> S : relay {to: B, id, data: sealed, notify: msg}
  S -> Q : push item (max 500, 14 giorni)
  S --> A : relay-stored → 🕓
  S -> B : relay-batch (ai socket di B connessi)
  S -> P : push se nessun socket di B è visibile
end
... B si ricollega ...
S -> B : state + relay-batch
B -> B : decifra, scarta i doppioni (stesso id)
B -> S : relay-ack {ids} → il server cancella
B -> A : {k:'ack'} → ✓✓
@enduml
```

## 9. WebRTC

### 9.1 Chiamata a due, anche verso un telefono in background

```plantuml
@startuml seq-chiamata
title Videochiamata con l'amico in background sul telefono
autonumber
participant "Browser A" as A
participant "Server" as S
participant "Servizio push" as P
participant "Telefono B" as B
participant "PC B" as B2

opt B risulta "in background" e nessun link aperto
  A -> S : ring {to: B, video, reqId}
  S -> P : push urgente "videochiamata"
  S --> A : ring-result {pushed}
  alt pushed = false
    A -> A : "non ha attivato le notifiche" (fine)
  end
  P -> B : notifica (requireInteraction, vibrazione)
  B -> B : l'utente apre l'app → hello → P2P ricreato
  A -> A : attende fino a 45 s che ci sia un link
end
A -> A : getUserMedia
A -> B : DC {k:'call', action:'invite', callId, video}
A -> B2 : DC {invite} (squillano tutti i dispositivi)
A -> S : notify {kind: video}
B -> B : risponde (ripiego solo audio)
B -> A : DC {action:'accept'}
A -> B2 : DC {action:'taken'} → smette di squillare
A <-> B : addMedia + rinegoziazione (segnali cifrati)
A <-> B : SRTP audio/video diretto
A -> B : DC {action:'end'} → removeMedia, riga in cronologia
@enduml
```

### 9.2 Trasferimento file

```plantuml
@startuml seq-file
title Trasferimento file P2P (chat a due)
autonumber
participant "Browser A" as A
participant "Browser B" as B
A -> A : link aperto? ≤ 500 MB?\ntransfer = uint32 casuale
A -> B : chat DC {k:'file-offer', id, name, size, mime, transfer}
B -> A : {k:'file-accept', id} (sul link da cui è arrivata l'offerta)
loop fino all'ultimo byte
  A -> B : file DC [uint32 transfer | 16 KiB]
  note right : bufferedAmount > 4 MiB:\nattende bufferedamountlow
end
B -> B : Blob → IndexedDB, anteprima
@enduml
```

Durante una chiamata o un trasferimento il telefono non passa in background (§6.5).

## 10. Riunioni

### 10.1 Topologia e inoltro selettivo

Ogni partecipante ha un solo `PeerLink` con l'host (polite e passivo dal lato ospite). L'host rimanda le tracce di ciascuno agli altri con `pc.addTrack(track, src.stream)` e fa da hub per chat, mani alzate e lavagna (messaggi JSON sul DataChannel, protetti da DTLS).

```plantuml
@startuml topologia-riunione
!pragma layout smetana
title Topologia di una riunione (max 12 persone)
node "Host\n(scheda meet.html)" as H
node "Ospite 1" as G1
node "Ospite 2" as G2
node "Ospite …" as G3
node "Server\n(stanza + segnali cifrati)" as S
H <--> G1 : PeerLink\n(media + DC)
H <--> G2 : PeerLink
H <--> G3 : PeerLink
H ..> S : WS meet
G1 ..> S
G2 ..> S
G3 ..> S
note bottom of H
  ≤ 6 persone: inoltra tutti i video (640×360, max 24 fps).
  > 6 persone: audio di tutti, video di 4 soltanto
  (schermo condiviso + ultimi a parlare) a 320×180.
  Upload con 12 persone: circa 10-15 Mbps.
end note
@enduml
```

```plantuml
@startuml attivita-inoltro
!pragma layout smetana
title Ciclo dell'host per scegliere quali video inoltrare
start
repeat
  :getStats() su ogni ospite\n(audioLevel inbound-rtp);
  if (qualcuno sopra 0,04?) then (sì)
    :il più forte diventa "speaker";
    :messaggio 'speaker' a tutti\n(riquadro evidenziato);
  endif
  if (partecipanti > 6?) then (sì)
    :scegli 4 video: chi condivide lo schermo,\npoi gli ultimi a parlare;
    :replaceTrack(traccia | null) sui sender\n(senza rinegoziare, max ogni 2 s);
    :scaleResolutionDownBy = 2\n(setParameters in serie);
  else (no)
    :tutti i video, risoluzione piena;
  endif
repeat while (riunione aperta)
stop
@enduml
```

`getSynchronizationSources()` non viene usato: con molti ospiti bloccava la scheda dell'host in Chrome.

### 10.2 Ingresso di un partecipante

```plantuml
@startuml seq-riunione
title Creazione della riunione e ingresso di un ospite
autonumber
actor Host as UH
participant "Scheda host\n(meet.js)" as H
participant "Server" as S
participant "Ospite\n(meet.js)" as G

UH -> H : "Crea riunione" (app.js)
H -> H : room 16 byte, segreto 18 byte\n…/meet.html#room.segreto
note right : gli amici scelti ricevono l'URL\ncome payload cifrato meet-invite
H -> S : WS ?meet=1&token
S --> H : meet-hello {user}
H -> S : meet-open {room}
S --> H : meet-opened
G -> G : roomKey = HKDF(segreto)
G -> S : WS ?meet=1[&token]
G -> S : meet-knock {room, seal(roomKey, {name}, "knock:room")}
S --> G : meet-waiting {pid}
S -> H : meet-knock {pid, user, data}
H -> H : open() fallisce → meet-deny automatico
UH -> H : Fai entrare (se < 12 persone)
H -> S : meet-admit {pid}
S -> G : meet-admitted
H -> H : PeerLink impolite + addMedia
G -> G : PeerLink polite, passive
H <-> G : offer/answer/ICE via meet-signal (cifrati)
G -> G : addMedia, attende rinegoziazione stabile
G -> H : DC {t:'hello', streamId, mic, cam, screen}
H -> G : DC {t:'welcome'}, roster, wb-sync (lavagna)
H -> G : inoltro delle tracce degli altri
H -> H : inoltro delle tracce di G agli altri
@enduml
```

**Messaggi sul DataChannel delle riunioni:** `hello`, `welcome`, `roster`, `state {mic, cam, screen, hand}`, `speaker`, `chat`, `lower` (l'host abbassa una mano), `wb` (operazione di lavagna, controllata dall'host e ridistribuita), `wb-sync` (lavagna completa per chi entra), `kicked`, `bye`. L'ordine delle mani alzate segue l'orologio dell'host. La lavagna usa coordinate normalizzate 0..10000, max 4000 punti per tratto e 800 coordinate per messaggio.

**Condivisione schermo senza webcam:** chi non ha webcam manda una traccia video “vuota” da un canvas, così il canale è già negoziato e lo schermo si inserisce con `replaceTrack`.

## 11. PWA, background e notifiche push

- **Manifest**: `display: standalone`, `start_url` e `scope` relativi, icone 180/192/512, maskable 192/512, badge 72.
- **Service worker** (`trillo-v7`): pre-carica la shell (compresi `vendor/noble-pq.js`, riunioni, lavagna, note legali); rete prima, cache come riserva se la rete fallisce, non risponde entro 4 s o nginx dà 502-504 (poi per 15 s si usa direttamente la cache); mai in cache `api/` e `ws`; offline restituisce `index.html` o `meet.html`.
- **Avvio senza server**: lo `state` ricevuto dal server (profilo, amici con chiavi pubbliche e segreti ML-KEM sigillati, gruppi con le buste) viene copiato in IndexedDB (`kv.snapshot`) e aggiornato a ogni variazione. All'avvio `loadSnapshot()` lo carica prima di elaborare i messaggi del server: amici offline, chiavi ricalcolate sul dispositivo dalla chiave privata non esportabile della sessione. Il primo `state` vero lo sostituisce. Un tentativo di WebSocket si abbandona dopo 10 s; l'attesa tra i tentativi arriva a 30 s. La copia si cancella con “Esci” e con la sessione scaduta.
- **Coda in uscita**: `kv.outbox` contiene gli id dei messaggi in uscita non ancora consegnati in P2P o confermati (`relay-stored`, `group-stored`); contenuto e stato (`waiting`) stanno nel messaggio. Dopo ogni `state`, `flushOutbox()` rilegge ogni messaggio, lo cifra con le chiavi del momento e lo spedisce in ordine; se il record non c'è più lo salta. Rispedire è innocuo: il destinatario scarta gli id già visti. I file a due escono con `offerWaitingFiles()` all'apertura del P2P.
- **Push nel service worker**: se una finestra di Trillo è visibile e a fuoco non mostra nulla; altrimenti `setAppBadge()` e `showNotification(nome, testo per tipo)` con `tag` per mittente, `requireInteraction` e vibrazione lunga per le chiamate. Il clic apre o porta avanti l'app sulla chat del mittente. Per i gruppi il `tag` è per gruppo, il titolo è il nome del gruppo letto da IndexedDB (`convNames` del destinatario) e il clic apre la chat del gruppo (`#chat=g:…`).
- **Iscrizione**: dopo il permesso, `pushManager.subscribe` con la chiave di `api/push-key` (se il server ha cambiato chiave l'iscrizione viene rifatta) e `push-subscribe` sul WebSocket.

```plantuml
@startuml seq-push
title Notifica push di un messaggio con l'app chiusa
autonumber
participant "Telefono B\n(service worker)" as B
participant "Server" as S
participant "Servizio push" as P
participant "Browser A" as A

B -> S : GET api/push-key
B -> P : pushManager.subscribe(chiave VAPID)
P --> B : {endpoint, keys}
B -> S : push-subscribe {sub}
... B chiude l'app: nessun socket visibile ...
A -> S : relay {to: B, data cifrato, notify: msg}
S -> S : coda; nessun socket di B visibile?\nlimite 2 s per coppia e tipo
S -> P : POST endpoint\naes128gcm({kind, from, name, ts})\nVAPID ES256, Urgency, TTL, Topic
P -> B : push
B -> B : showNotification("Anna", "ti ha scritto un messaggio")
B -> B : tocco → apre la chat di A
B -> S : WebSocket → state + relay-batch → decifra
@enduml
```

**Limiti delle piattaforme:** su iPhone/iPad le push arrivano solo con l'app installata (iOS 16.4+) e iOS sospende l'app appena va in background; su Android Chrome congela la pagina dopo qualche minuto ma le push arrivano anche a browser chiuso. Non esiste una schermata di chiamata nativa (CallKit): arriva una notifica.

## 12. Deploy

### 12.1 Sviluppo

```bash
npm install
npm start            # server Node su http://localhost:8080
npm run start:rust   # server Rust (serve Rust: https://rustup.rs)
```

### 12.2 Produzione sul Raspberry Pi

```plantuml
@startuml deploy
!pragma layout smetana
title Deploy su Raspberry Pi (dal 22/12/2026)
actor "Utenti\n(browser / PWA)" as U
node "Router di casa\n443 → Pi" as R
node "Raspberry Pi (aarch64)" as PI {
  component "nginx\nTLS, location /trillo/\nUpgrade WebSocket, X-Real-IP" as NG
  component "trillo.service (systemd utente)\n~/.local/bin/trillo-server\nporta 8092, client incluso" as N
  component "server.js\n(riserva)" as NODE
  database "~/trillo/data/server.json\n+ copie prima di ogni installazione" as D
  file "log nginx\n(logrotate 30 giorni)" as L
}
cloud "Servizi push" as P
cloud "STUN (+ TURN opzionale)" as ICE
U --> R : HTTPS / WSS
R --> NG
NG --> N : HTTP + WebSocket
N --> D
NODE ..> D : stesso formato
NG --> L
N --> P : Web Push
U ..> ICE
@enduml
```

Blocco nginx (dal README):

```nginx
location = /trillo { return 301 /trillo/; }
location /trillo/ {
    proxy_pass http://127.0.0.1:8092/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;   # richiede la map $http_upgrade
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;            # serve al limite di accesso per IP
    proxy_read_timeout 3600s;
}
```

### 12.3 Aggiornamento

```plantuml
@startuml attivita-aggiornamento
!pragma layout smetana
title Aggiornamento del server sul Raspberry
start
:scripts/build-rust.sh\n(cargo zigbuild: aarch64, armv7, x86_64 musl);
:copia dist/ sul Raspberry;
:bash installa-rust.sh;
:legge porta e file dati\ndal servizio in esecuzione;
:copia di sicurezza del file dati;
:drop-in systemd che avvia trillo-server\nsulla stessa porta e sugli stessi dati;
:riavvio e controllo che risponda;
if (risponde?) then (sì)
  :in produzione;
else (no)
  :torna da solo al server precedente;
endif
stop
@enduml
```

Il client è dentro l'eseguibile: modificare i file in `~/trillo/public` non ha effetto, va ricompilato. Dopo un aggiornamento che cambia il protocollo P2P tutti devono ricaricare l'app (client vecchi e nuovi non si collegano tra loro). `bash installa-rust.sh --torna-a-node` torna al server Node. Log: `journalctl _SYSTEMD_USER_UNIT=trillo.service`.

## 13. Test

| Comando | Cosa verifica |
|---|---|
| `npm run test:e2e` | Due Chrome con media finti: registrazione, invito, P2P, messaggi, trillo, file, vocale, videochiamata, coda offline, nessun testo in chiaro sul server. |
| `npm run test:multi` | Stesso utente su due dispositivi: collegamenti per dispositivo, messaggi e chiamate a entrambi. |
| `npm run test:rate` | Limite di accesso per IP dietro proxy. |
| `npm run test:pq` / `test:pq-e2e` | ML-KEM e chiavi ibride (senza browser); aggiornamento degli account e passaggio a 🛡️ PQ nel browser. |
| `npm run test:group` | Quattro utenti, membri non amici fra loro, coda offline, cambio membri, uscita con nuova chiave, secondo dispositivo, reazioni, ricerca. |
| `npm run test:meet` | Host, amico invitato, ospite senza account. |
| `npm run test:meet-big` | Riunione da 8 persone: inoltro selettivo, lavagna, schermo. |
| `npm run test:pwa` | App in `/trillo/` dietro un proxy, service worker, push con un finto servizio push, telefono in background, chiamata che sveglia. |
| `npm run test:offline` | Avvio senza server (connessione rifiutata, server muto, 502): amici, gruppi, cronologia, chiavi; ricollegamento da solo; sessione scaduta. |
| `npm run test:delete` | Cancellazione per tutti e solo per sé: diretta, file (anche a metà invio), amico offline, gruppo, richiesta contraffatta, senza server. |
| `npm run test:rust` | Test unitari Rust. |
| `npm run test:protocol` | Stesse risposte da Node e Rust, passo per passo (`SERVER_CMD="node server.js"` per Node). |
| `npm run test:migration` | Node → Rust → Node sullo stesso file dati. |

`SERVER_CMD=server-rs/target/release/trillo-server npm run test:pwa` esegue il client vero contro il server Rust.

## 14. Sicurezza: minacce e mitigazioni

| Minaccia | Mitigazione | Rischio residuo |
|---|---|---|
| Server curioso | E2E AES-256-GCM con chiavi derivate nel browser | Metadati (chi, quando, quanto, chi è in quale gruppo) |
| “Registra oggi, decifra domani” con un computer quantistico | Chiave ibrida P-256 + ML-KEM-768, anti-downgrade | Audio/video dipendono dal DTLS del browser |
| Server che sostituisce una chiave pubblica | Impronta nel link d'invito, pin TOFU con avviso, numero di sicurezza; segreti ML-KEM sigillati con la chiave classica e legati agli id delle chiavi | Invito alterato insieme alla sua impronta |
| Server che si inserisce in WebRTC | SDP/ICE cifrati e autenticati (amicizia o stanza) | — |
| Server che aggiunge un membro a un gruppo | Le buste le firma (sigilla) il proprietario e contengono l'elenco dei membri; i messaggi di mittenti fuori elenco vengono scartati | Il server può non consegnare (negazione del servizio) |
| Replay o reindirizzamento | AAD con direzione, versione, gruppo ed epoca; id univoci, scarto dei duplicati | — |
| Furto del file dati | Password mai inviata; scrypt su authKey; chiave privata e seme ML-KEM cifrati con PBKDF2 310k | Attacco a dizionario su password deboli |
| Enumerazione utenti | Sale fittizio stabile, stesso errore per utente o password | La registrazione rivela se un nome è occupato |
| Brute force | 30 tentativi / 15 min per IP reale del client | Molti IP diversi |
| XSS | CSP `script-src 'self'`, testo inserito con `textContent` | — |
| Contenuto delle push | Solo tipo, mittente e id del gruppo, cifrati per il browser (RFC 8291) | I servizi push vedono quando arriva una notifica |
| Ospite non invitato in riunione | Segreto nel frammento dell'URL, nome cifrato, sala d'attesa | Chi ha il link può bussare |
| Host di riunione malevolo | — (per progetto l'host vede tutto) | Dichiarato nelle note legali |
| Furto della chiave privata | — | Nessuna forward secrecy |

## 15. Debito tecnico e prossimi passi

- **Double Ratchet** (forward secrecy) per le conversazioni a due; firme per mittente nei gruppi.
- **Coda offline per dispositivo**: oggi il primo dispositivo che conferma fa cancellare i blob anche per gli altri.
- **Sincronizzazione della cronologia** tra i dispositivi dello stesso utente.
- **Cronologia cifrata a riposo** con una chiave derivata dalla password.
- **TURN** (coturn) per reti restrittive.
- **Persistenza**: ogni modifica riscrive l'intero JSON; con molti utenti meglio SQLite.
- **Prove su dispositivi reali** di chiamate tra più dispositivi, gruppi e riunioni grandi sul Raspberry.
