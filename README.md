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
npm run test:pq      # test della crittografia post-quantistica (senza browser)
npm run build:vendor # rigenera public/vendor/noble-pq.js da @noble/post-quantum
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
- I **gruppi**: chi ne fa parte e chi lo gestisce, più le buste con la chiave del gruppo cifrata per ciascun membro (il nome del gruppo sta solo lì dentro, cifrato).
- La **coda offline**: blob già cifrati per chi non è connesso. Vengono cancellati appena il destinatario conferma la ricezione (o dopo 14 giorni).

Non conserva mai messaggi in chiaro, né la cronologia, né i file.

### Chiavi e cifratura
- Alla registrazione il browser genera una coppia di chiavi **ECDH P-256** (WebCrypto).
- La password non lascia mai il browser: al server arriva solo una chiave derivata con PBKDF2 (310.000 iterazioni), che il server a sua volta conserva con scrypt. Una seconda derivazione indipendente cifra la chiave privata (AES-GCM) prima di salvarla sul server, così puoi accedere da un altro dispositivo.
- Per ogni amicizia: ECDH tra le due chiavi → HKDF → chiave **AES-256-GCM**. Ogni messaggio è legato a mittente e destinatario (dati autenticati), quindi il server non può rigirarlo.
- I **segnali WebRTC** (offerte SDP con le impronte DTLS) sono cifrati e autenticati con la chiave dell'amicizia: il server non può sostituirli e mettersi in mezzo alla connessione P2P.
- **Post-quantistica (ibrida)**: ogni utente ha anche una chiave **ML-KEM-768** (FIPS 203, libreria [@noble/post-quantum](https://github.com/paulmillr/noble-post-quantum), in `public/vendor/`). Per ogni amicizia ciascuno incapsula un segreto verso la chiave ML-KEM dell'altro e lo deposita sul server sigillato con la chiave classica (così il server non può sostituire le chiavi ML-KEM). La chiave dell'amicizia diventa HKDF(ECDH ‖ segreto A→B ‖ segreto B→A): resta sicura finché regge **almeno uno** tra P-256 e ML-KEM, quindi anche contro chi registra il traffico oggi per decifrarlo con un futuro computer quantistico. Messaggi, file, vocali e segnali delle chiamate usano questa chiave (formato `2.iv.ct`); la chat mostra **🛡️ PQ** quando è attiva. Dopo il primo messaggio ibrido di un amico, i suoi messaggi solo classici vengono rifiutati.
- **Account esistenti**: al primo accesso con la password il browser genera la chiave ML-KEM e ricifra la chiave privata; gli amici passano da soli alla chiave ibrida quando entrambi sono aggiornati. Fino ad allora tutto continua a funzionare con la chiave classica, e la cronologia resta. Le riunioni usano già solo AES-256 con un segreto nel link, che è resistente ai computer quantistici.
- Audio e video delle chiamate viaggiano in DTLS-SRTP, gestito dal browser: la cifratura post-quantistica lì dipende dal browser e non dall'app.
- Il **link d'invito** contiene l'impronta della chiave di chi invita: chi lo apre verifica che il server gli abbia dato la chiave giusta.
- Ogni conversazione ha un **numero di sicurezza** (🛡️ nella finestra di chat) da confrontare a voce per una verifica completa. Se la chiave di un amico cambia, la chat mostra un avviso.

### Consegna dei messaggi
1. Se c'è il canale P2P aperto, il messaggio va diretto (✓, poi ✓✓ quando il dispositivo dell'amico conferma la ricezione).
2. Altrimenti passa dal server già cifrato: se l'amico è online arriva subito, se è offline resta in coda (🕓) finché non si riconnette.
3. File e chiamate richiedono che entrambi siate online (passano solo in P2P).

## Funzioni
- Registrazione/accesso, stato (Online, Occupato, Torno subito, Invisibile), nome e messaggio personale modificabili.
- Lista amici con sezioni Gruppi/Online/Offline, notifiche di ingresso in linea.
- **Chat di gruppo** cifrate end-to-end e **reazioni** (👍 ❤️ 😂 😮 😢 🙏) anche nelle chat a due.
- **Ricerca** nei messaggi e nei file di tutte le conversazioni, solo sul dispositivo.
- Finestre di chat trascinabili e ridimensionabili (a schermo intero su telefono), emoticon testuali convertite automaticamente (`:)` → 🙂), “sta scrivendo...”, ricevute di consegna.
- **Trillo**: fa tremare la finestra dell'amico, con suono e vibrazione sul telefono.
- **Messaggi vocali** (fino a 2 minuti).
- **File** di qualsiasi tipo fino a 500 MB, anche trascinandoli nella finestra, con anteprima per immagini, audio e video.
- **Chiamate vocali e videochiamate**, con microfono/videocamera disattivabili.
- **Riunioni e chiamate di gruppo** apribili via link, con webcam, chat e condivisione dello schermo (vedi sotto).
- Suoni sintetizzati al volo, notifiche del sistema, installazione come app.

## Gruppi

Da “👪 Gruppo” scegli un nome e alcuni amici. Nel gruppo ci si scrive anche tra persone che non sono amiche fra loro: messaggi, vocali, file fino a 2 MB e reazioni. Chi crea il gruppo lo gestisce (🛡️ nella finestra → Modifica: nome, chi entra, chi esce); gli altri possono uscire quando vogliono.

Come sono cifrati:
- Il gruppo ha una **chiave AES-256 casuale** per ogni “epoca”. Chi gestisce il gruppo la mette in una **busta per ogni membro**, sigillata con la chiave della loro amicizia: quindi con la chiave **ibrida P-256 + ML-KEM-768** quando è attiva, altrimenti con quella classica. Per i propri altri dispositivi usa una busta per se stesso (ECDH e ML-KEM verso la propria chiave).
- Le buste stanno sul server (le ultime 5 epoche): ogni dispositivo dei membri le trova al collegamento, anche dopo giorni offline o su un dispositivo nuovo. Il server non può aprirle e non conosce nemmeno il **nome del gruppo**, che sta solo dentro le buste.
- I messaggi (`g<epoca>.iv.ct`) passano cifrati dalla coda del server: una copia per membro, cancellata appena consegnata. Gruppo, epoca e mittente sono nei dati autenticati, e un messaggio viene accettato solo se il mittente è nell'elenco dei membri che chi gestisce il gruppo ha messo nella busta di quell'epoca. Se il server aggiunge qualcuno di nascosto, quello non riceve la chiave e la finestra di info lo segnala.
- Ogni modifica dei membri o del nome genera **una chiave nuova**. Quando qualcuno esce da solo, il server smette subito di consegnargli i messaggi e chi gestisce il gruppo cambia chiave in automatico appena è online.
- Per distribuire le chiavi tramite le amicizie, chi gestisce il gruppo deve essere amico di tutti i membri; se un'amicizia finisce, quella persona esce dai gruppi di quell'amico.

Limiti: tra membri dello stesso gruppo il mittente è garantito da chiave del gruppo + server (non c'è una firma per ogni messaggio, come invece nei *sender keys* di Signal); finché chi gestisce un gruppo non torna online dopo un'uscita, si continua con la chiave precedente.

## Ricerca

“🔍 Messaggi” (o **Ctrl+K**, o Invio nella casella degli amici) cerca in tutte le conversazioni, gruppi compresi; 🔍 dentro una chat cerca solo lì. Trova testi, nomi dei file, vocali e link, senza badare a maiuscole e accenti (“perche” trova “perché”), con filtri per tipo e conversazione. Un clic sul risultato apre la chat sul messaggio, anche se è vecchio. La ricerca avviene **solo sul dispositivo**, nello storico IndexedDB: il server non ha nulla in chiaro da cercare, quindi ogni dispositivo trova ciò che ha ricevuto lui.

## Riunioni via link

Da “👥 Riunione” (o dal pulsante 👥 in una chat) si crea una riunione: si apre una nuova scheda che la **ospita nel tuo browser**, e gli amici scelti ricevono il link cifrato in chat. Il link si può mandare anche a chi non ha un account: entra come ospite scegliendo un nome.

```
              Ospite B
                 │  WebRTC
 Ospite C ── Host (browser di chi ha creato la riunione) ── Ospite D
                 │
            Server: solo sala d'attesa e segnali cifrati
```

- **Tutto passa dall'host**: ogni partecipante ha una connessione diretta con l'host, che inoltra a tutti audio, video e chat. Nessun server multimediale; finché la scheda dell'host è aperta, la riunione esiste.
- **Il segreto sta nel link** (`/meet.html#stanza.segreto`): la parte dopo `#` non arriva mai al server. Da lì si ricava la chiave che cifra e autentica i segnali WebRTC, quindi il server non può infilarsi nelle connessioni. Chi non conosce il segreto viene respinto in automatico.
- **Sala d'attesa**: l'host fa entrare (o rifiuta) chi bussa, oppure attiva “Fai entrare tutti senza chiedere”. Può anche rimuovere un partecipante. Gli utenti Trillo connessi sono indicati con il loro @nome verificato dal server; gli altri appaiono come “Ospite”.
- **Funzioni**: griglia delle webcam, microfono/webcam on/off con stato visibile a tutti, condivisione dello schermo, chat di gruppo (non salvata: sparisce a fine riunione), elenco partecipanti.
- **Limite**: massimo 8 persone. L'host invia a ogni partecipante i flussi di tutti gli altri, quindi la sua connessione in upload è il collo di bottiglia: per riunioni grandi servirebbe un server multimediale (SFU), che però non rispetterebbe il vincolo “tutto su un partecipante”.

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

Per gruppi, reazioni e ricerca (quattro utenti, chi non è amico di chi, coda offline, cambio membri, uscita con nuova chiave, secondo dispositivo):

```bash
DATA_FILE=/tmp/trillo-group.json PORT=8090 npm start &
DATA_FILE=/tmp/trillo-group.json npm run test:group
```

Per le riunioni (host, amico invitato dal messenger e ospite senza account):

```bash
DATA_FILE=/tmp/trillo-meet.json PORT=8090 npm start &
npm run test:meet
```

Il test del messenger apre due browser Chrome con videocamera e microfono finti e verifica: registrazione, invito, connessione P2P, messaggi, trillo, invio file, vocale, videochiamata, coda offline e assenza di testo in chiaro sul server. Imposta `CHROME` se Chrome non è in `/usr/bin/google-chrome`.
