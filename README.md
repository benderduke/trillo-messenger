# Trillo Messenger

Un messenger web in stile anni 2000 (lista amici, stati, messaggio personale, finestre di chat e i mitici **trilli**), ma con la privacy di oggi:

- **Cifratura end-to-end** di tutto: messaggi, trilli, vocali, file, chiamate.
- **Le chat restano solo sui dispositivi** di chi chatta (IndexedDB del browser). Il server non ha cronologia.
- **Peer-to-peer**: chat, file e videochiamate viaggiano direttamente tra i browser via WebRTC.
- **Amicizie solo tramite link d'invito** monouso.
- **PWA**: si installa su desktop e telefono, nessuna app store.

## Avvio rapido

```bash
npm install
npm start            # http://localhost:8080
```

Apri due browser diversi (o una finestra normale e una in incognito), registra due utenti, crea un invito con “Aggiungi amico” e apri il link dall'altro browser.

Variabili d'ambiente:

| Variabile | Default | Uso |
|---|---|---|
| `PORT` | `8080` | porta HTTP |
| `DATA_FILE` | `data/server.json` | dove il server salva account, amicizie e coda offline |
| `ICE_SERVERS` | STUN pubblico Google | JSON con server STUN/TURN, es. `[{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]` |

In produzione serve **HTTPS** (fotocamera, microfono e WebCrypto funzionano solo in contesto sicuro; `localhost` è l'eccezione). Il modo più semplice è mettere Caddy o nginx davanti al server Node.

## Architettura

```
 Browser A  ──────── WebRTC (DTLS) diretto: chat, trilli, file, audio/video ────────  Browser B
    │                                                                                    │
    └──── WebSocket: login, presenza, inviti, segnali WebRTC cifrati, coda offline ──────┘
                                       Server Node.js
```

### Cosa conserva il server
- Account: nome utente, nome visualizzato, messaggio personale, chiave **pubblica**, chiave privata **cifrata con la password** (il server non può aprirla).
- Le amicizie (chi è amico di chi), per inoltrare presenza e segnali solo tra amici.
- Inviti non ancora usati (scadono dopo 7 giorni).
- La **coda offline**: blob già cifrati per chi non è connesso. Vengono cancellati appena il destinatario conferma la ricezione (o dopo 14 giorni).

Non conserva mai messaggi in chiaro, né la cronologia, né i file.

### Chiavi e cifratura
- Alla registrazione il browser genera una coppia di chiavi **ECDH P-256** (WebCrypto).
- La password non lascia mai il browser: al server arriva solo una chiave derivata con PBKDF2 (310.000 iterazioni), che il server a sua volta conserva con scrypt. Una seconda derivazione indipendente cifra la chiave privata (AES-GCM) prima di salvarla sul server, così puoi accedere da un altro dispositivo.
- Per ogni amicizia: ECDH tra le due chiavi → HKDF → chiave **AES-256-GCM**. Ogni messaggio è legato a mittente e destinatario (dati autenticati), quindi il server non può rigirarlo.
- I **segnali WebRTC** (offerte SDP con le impronte DTLS) sono cifrati e autenticati con la chiave dell'amicizia: il server non può sostituirli e mettersi in mezzo alla connessione P2P.
- Il **link d'invito** contiene l'impronta della chiave di chi invita: chi lo apre verifica che il server gli abbia dato la chiave giusta.
- Ogni conversazione ha un **numero di sicurezza** (🛡️ nella finestra di chat) da confrontare a voce per una verifica completa. Se la chiave di un amico cambia, la chat mostra un avviso.

### Consegna dei messaggi
1. Se c'è il canale P2P aperto, il messaggio va diretto (✓, poi ✓✓ quando il dispositivo dell'amico conferma la ricezione).
2. Altrimenti passa dal server già cifrato: se l'amico è online arriva subito, se è offline resta in coda (🕓) finché non si riconnette.
3. File e chiamate richiedono che entrambi siate online (passano solo in P2P).

## Funzioni
- Registrazione/accesso, stato (Online, Occupato, Torno subito, Invisibile), nome e messaggio personale modificabili.
- Lista amici con gruppi Online/Offline, ricerca, notifiche di ingresso in linea.
- Finestre di chat trascinabili e ridimensionabili (a schermo intero su telefono), emoticon testuali convertite automaticamente (`:)` → 🙂), “sta scrivendo...”, ricevute di consegna.
- **Trillo**: fa tremare la finestra dell'amico, con suono e vibrazione sul telefono.
- **Messaggi vocali** (fino a 2 minuti).
- **File** di qualsiasi tipo fino a 500 MB, anche trascinandoli nella finestra, con anteprima per immagini, audio e video.
- **Chiamate vocali e videochiamate**, con microfono/videocamera disattivabili.
- Suoni sintetizzati al volo, notifiche del sistema, installazione come app.

## Limiti noti e prossimi passi
- **Forward secrecy**: la chiave di ogni amicizia è statica. Il passo successivo è un Double Ratchet (stile Signal) per i messaggi.
- **TURN**: dietro NAT simmetrici o reti aziendali la connessione diretta può fallire; serve un server TURN (es. coturn) in `ICE_SERVERS`.
- **Più dispositivi**: puoi accedere da più dispositivi, ma ognuno ha la sua cronologia. Una scheda alla volta per browser.
- **Cronologia locale in chiaro**: è protetta dal browser/sistema operativo ma non cifrata a riposo con la password.
- **Archivio del server** in un file JSON: va benissimo per un prototipo, per molti utenti meglio SQLite/Postgres.

## Test end-to-end

```bash
DATA_FILE=/tmp/trillo-test.json PORT=8090 npm start &
DATA_FILE=/tmp/trillo-test.json npm run test:e2e
```

Il test apre due browser Chrome con videocamera e microfono finti e verifica: registrazione, invito, connessione P2P, messaggi, trillo, invio file, vocale, videochiamata, coda offline e assenza di testo in chiaro sul server. Imposta `CHROME` se Chrome non è in `/usr/bin/google-chrome`.
