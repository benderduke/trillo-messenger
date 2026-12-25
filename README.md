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
| `TRUST_PROXY` | `127.0.0.1,::1` | indirizzi dei reverse proxy da cui accettare `X-Real-IP` e `X-Forwarded-For` (per il limite ai tentativi di accesso) |
| `ICE_SERVERS` | STUN pubblico Google | JSON con server STUN/TURN, es. `[{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]` |
| `VAPID_SUBJECT` | URL del repository | contatto (`mailto:` o `https:`) inviato ai servizi push insieme alle notifiche |

In produzione serve **HTTPS** (fotocamera, microfono, WebCrypto, service worker e notifiche push funzionano solo in contesto sicuro; `localhost` è l'eccezione). Il modo più semplice è mettere Caddy o nginx davanti al server Node.

L'app usa solo percorsi relativi, quindi può stare anche in una sottocartella del sito. Esempio nginx per `https://example.org/trillo/` (serve la `map $http_upgrade $connection_upgrade` per il WebSocket):

```nginx
location = /trillo { return 301 /trillo/; }
location /trillo/ {
    proxy_pass http://127.0.0.1:8092/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 3600s;
}
```

Il limite di 30 tentativi di accesso ogni 15 minuti vale per indirizzo IP: per questo serve la riga `X-Real-IP`, altrimenti il server vede solo l'indirizzo del proxy e il limite diventa unico per tutti. Con Caddy aggiungi `header_up X-Real-IP {remote_host}` al `reverse_proxy`.

## App sul telefono e background

- **Installazione**: manifest completo (icone normali e *maskable*, `display: standalone`) e service worker. Su Android/Chrome compare il pulsante 📲 o “Installa app” nel menu; su iPhone/iPad si installa da Safari con Condividi → “Aggiungi alla schermata Home”. Il menu ⋯ spiega come fare sul dispositivo in uso.
- **Avvio senza server**: su un dispositivo già usato Trillo si apre anche se il server (o internet) non c'è. Sblocca le chiavi, mostra amici, gruppi e cronologia, avvisa con una striscia gialla e si ricollega da solo quando il server torna. I messaggi scritti nel frattempo restano sul dispositivo (⏳) e partono da soli, in ordine, quando il server torna; i file delle chat a due partono appena i due amici sono collegati in diretta. L'app deve essere aperta perché l'invio avvenga. Il primo accesso su un dispositivo e il rientro dopo “Esci” richiedono il server.
- **Notifiche push** (Web Push con chiavi VAPID, generate al primo avvio e salvate nel file dati): messaggi, trilli, vocali, inviti alle riunioni e chiamate avvisano anche con l'app chiusa. La notifica dice solo *chi* e *che cosa* (“ti ha scritto un messaggio”): il testo resta cifrato e si legge aprendo l'app. Il server manda la push solo se nessuna finestra dell'utente è in primo piano.
- **Telefono in background**: se l'app resta nascosta per 15 secondi (e non c'è una chiamata o un file in corso), il telefono chiude il P2P e lo dice al server. Gli amici vedono “app in background” e mandano tutto via server, cifrato, con la notifica push; niente va perso anche se il sistema congela o chiude la pagina.
- **Chiamate verso un telefono in background**: la chiamata fa “squillare” il telefono con una notifica urgente e aspetta fino a 45 secondi che l'amico apra l'app; appena torna in primo piano il P2P si ricrea e la chiamata suona.
- **Wake Lock**: durante chiamate e riunioni lo schermo resta acceso (dove il browser lo permette).
- **Ritorno in primo piano**: riconnessione immediata al server (con verifica del socket, che dopo una pausa lunga può essere morto senza saperlo) e ripristino del P2P; si azzera anche il badge sull'icona.

Limiti che nessuna web app può superare:
- **iPhone/iPad**: le push arrivano solo se Trillo è installato sulla schermata Home (iOS 16.4 o successivo) e dopo aver toccato “Attiva le notifiche”. Appena l'app va in background iOS la sospende: WebSocket e P2P si fermano subito, e una chiamata in corso si interrompe se si cambia app o si blocca lo schermo. Non esiste una schermata di chiamata in arrivo come per le app native (CallKit): arriva una notifica, toccandola si apre l'app.
- **Android**: Chrome tiene viva la pagina in background per qualche minuto, poi la congela; le push arrivano comunque, anche a browser chiuso. Una chiamata già in corso può proseguire con l'app in background, ma non c'è una suoneria a schermo intero come per le app native: arriva una notifica con vibrazione.
- In generale la consegna delle push dipende dal servizio del browser (Google, Apple, Mozilla) e dal risparmio energetico del telefono: di solito sono pochi secondi.

## Server in Rust

`server-rs/` contiene lo stesso server riscritto in Rust: un solo eseguibile statico di circa 5 MB, con il client dentro, senza Node né `npm install`. Protocollo, API, variabili d'ambiente e formato di `data/server.json` sono quelli di `server.js`, quindi si passa dall'uno all'altro senza conversioni e senza che gli utenti debbano rifare l'accesso. Supporta già lo scambio post-quantistico e i gruppi.

```bash
npm run start:rust        # compila e avvia (serve Rust, https://rustup.rs)
npm run test:rust         # test unitari
npm run test:protocol     # stesse risposte del server Node, passo per passo
npm run test:migration    # Node -> Rust -> Node sullo stesso file dati
scripts/build-rust.sh     # eseguibili per Raspberry (64 e 32 bit) e PC in dist/
```

I due test su protocollo e migrazione usano `server-rs/target/release/trillo-server` (o `RUST_SERVER`). `SERVER_CMD=server-rs/target/release/trillo-server npm run test:pwa` prova il client vero.

**Sul Raspberry**: copia lì la cartella `dist/` e lancia `bash installa-rust.sh`. Fa una copia dei dati, sostituisce l'avvio di `trillo.service` e controlla che risponda; se non parte torna da solo a Node. `bash installa-rust.sh --torna-a-node` torna indietro quando vuoi.

Variabili in più: `PUBLIC_DIR` (legge il client da una cartella invece che dall'eseguibile), `HOST` (indirizzo su cui ascoltare), `TRUST_PROXY` (IP dei proxy fidati oltre a quelli locali, separati da virgole).

Differenze volute rispetto a Node: se il file dati è rovinato il server non parte, invece di ricominciare da vuoto e sovrascriverlo; allo spegnimento salva le ultime modifiche; dopo una modifica al client in `public/` va ricompilato (o si usa `PUBLIC_DIR`).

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
- **Cancellazione** (🗑 accanto al messaggio): chi ha scritto un messaggio o un file lo elimina per tutti, chi l'ha ricevuto solo dalla propria chat. Funziona anche senza server: la richiesta parte da sola al ritorno.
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
- **Funzioni**: griglia delle webcam, microfono/webcam on/off con stato visibile a tutti, chat di gruppo (non salvata: sparisce a fine riunione), elenco partecipanti, riquadro evidenziato per chi sta parlando.
- **✋ Alzata di mano** (anche Alt+H): coda in ordine di alzata nel pannello Persone, manina sul riquadro, avviso agli altri. L'host può abbassare la mano di chiunque.
- **🖍️ Lavagna condivisa**: colori, spessori, gomma, annulla il proprio ultimo tratto, salva in PNG; solo l'host cancella tutto. I tratti viaggiano cifrati come la chat; l'host li controlla e li manda anche a chi entra dopo.
- **🖥️ Condivisione schermo** (anche senza webcam): lo schermo condiviso va in evidenza al centro, gli altri in una striscia. Clic su un riquadro = in evidenza, doppio clic = schermo intero.
- **Limite: 12 persone**, scelta voluta per non avere server multimediali. Fino a 6 persone l'host inoltra tutti i video. Oltre, l'host misura chi parla e inoltra l'audio di tutti ma il video solo di 4 persone (chi condivide lo schermo e chi ha parlato per ultimo), in 320×180; gli altri appaiono con l'avatar. Il cambio avviene senza rinegoziare (`replaceTrack`), al massimo ogni 2 secondi. Il collo di bottiglia resta il computer e l'upload dell'host: con 12 persone servono circa 10-15 Mbps in upload e un PC recente.

## Limiti noti e prossimi passi
- **Forward secrecy**: la chiave di ogni amicizia è statica. Il passo successivo è un Double Ratchet (stile Signal) per i messaggi.
- **TURN**: dietro NAT simmetrici o reti aziendali la connessione diretta può fallire; serve un server TURN (es. coturn) in `ICE_SERVERS`.
- **Più dispositivi**: puoi restare online su più dispositivi insieme. Messaggi, file e chiamate degli amici arrivano a tutti (alla chiamata risponde uno e gli altri smettono di squillare), ma ognuno ha la sua cronologia e non vede ciò che scrivi dagli altri. Una scheda alla volta per browser.
- **Cronologia locale in chiaro**: è protetta dal browser/sistema operativo ma non cifrata a riposo con la password.
- **Archivio del server** in un file JSON: va benissimo per un prototipo, per molti utenti meglio SQLite/Postgres.

## Test end-to-end

```bash
DATA_FILE=/tmp/trillo-test.json PORT=8090 npm start &
DATA_FILE=/tmp/trillo-test.json npm run test:e2e
```

Lo stesso utente su due dispositivi, e il limite ai tentativi di accesso (questi avviano da soli il server):

```bash
npm run test:multi
npm run test:rate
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

Per l'app installabile, le notifiche push e il telefono in background (avvia da solo server, un proxy su `/trillo/` e un finto servizio push):

```bash
npm run test:pwa
```

Per la cancellazione di messaggi e file (in diretta, in coda, senza server, nei gruppi, richieste contraffatte):

```bash
npm run test:delete
```

Per l'avvio senza server, con connessione rifiutata, server muto e nginx senza Trillo (avvia da solo server e proxy):

```bash
npm run test:offline
```

Riunione da 8 persone (scatta l'inoltro dei soli video di chi parla), lavagna e schermo: `npm run test:meet-big` con lo stesso server.

Il test del messenger apre due browser Chrome con videocamera e microfono finti e verifica: registrazione, invito, connessione P2P, messaggi, trillo, invio file, vocale, videochiamata, coda offline e assenza di testo in chiaro sul server. Imposta `CHROME` se Chrome non è in `/usr/bin/google-chrome`.
