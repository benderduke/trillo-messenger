# Trillo Messenger · Analisi funzionale

| | |
|---|---|
| **Versione documentata** | 0.2.0 (branch `main`, commit `8d86588`) |
| **Data** | 5 dicembre 2026 |
| **Documento collegato** | [Analisi tecnica](analisi-tecnica.md) |

> I diagrammi sono scritti in PlantUML. Si possono vedere con l'estensione PlantUML di VS Code / IntelliJ, con `plantuml docs/*.md` oppure incollandoli su <https://www.plantuml.com/plantuml>.

---

## 1. Scopo e visione

Trillo Messenger è un **messenger web in stile anni 2000** (lista amici, stati, messaggio personale, finestre di chat, i “trilli” che fanno tremare la finestra) costruito però con i criteri di privacy di oggi:

- tutto ciò che si scrive, si dice o si invia è **cifrato end-to-end**: il server non può leggerlo;
- le conversazioni **restano solo sui dispositivi** di chi le fa, il server non ha cronologia;
- chat, file e chiamate viaggiano **direttamente tra i browser** (peer-to-peer) quando entrambi sono online;
- si diventa amici **solo tramite link d'invito monouso**: non esiste ricerca utenti né rubrica pubblica;
- è una **PWA**: si usa dal browser e si installa su desktop e telefono senza passare da uno store.

Il progetto è personale e non commerciale, pensato per amici e conoscenti e ospitato su un server domestico (Raspberry Pi dietro nginx).

## 2. Attori

| Attore | Descrizione |
|---|---|
| **Visitatore** | Chi apre l'app senza account. Può registrarsi, accedere o aprire un link d'invito (che resta in attesa fino all'accesso). |
| **Utente** | Persona registrata e collegata. Gestisce profilo, amici, chat, chiamate e riunioni. |
| **Amico** | Un altro utente con cui esiste un'amicizia. È l'unico con cui si possono scambiare messaggi, segnali e presenza. |
| **Host di riunione** | Utente che crea una riunione. Il suo browser ospita la riunione: fa entrare gli altri e inoltra audio, video e chat. |
| **Partecipante di riunione** | Chiunque abbia il link della riunione: un utente Trillo (identificato come `@nome`) o un **ospite** senza account. |
| **Gestore del servizio** | Chi amministra il server (avvio, configurazione, log, cancellazione account su richiesta). Non ha accesso ai contenuti. |

## 3. Glossario

| Termine | Significato |
|---|---|
| **Trillo** | “Scossone” mandato a un amico: la sua finestra trema, suona e il telefono vibra. |
| **Messaggio personale** | Frase breve (max 140 caratteri) mostrata sotto il nome nella lista amici. |
| **Stato** | Online, Occupato, Torno subito, Invisibile (per gli altri appare Offline). |
| **Link d'invito** | `https://…/#invite=<token>.<impronta>`: crea un'amicizia, vale una volta sola, scade dopo 7 giorni. |
| **Impronta (fingerprint)** | Riassunto della chiave pubblica di un utente; nel link d'invito permette di verificare che il server non abbia sostituito la chiave. |
| **Numero di sicurezza** | Sei gruppi di cinque cifre, uguali sui due dispositivi di un'amicizia, da confrontare a voce. |
| **Coda offline** | Messaggi già cifrati che il server tiene per un amico non connesso e cancella appena consegnati. |
| **P2P / canale diretto** | Connessione WebRTC tra due browser: chat, file e chiamate passano di lì. |
| **Sala d'attesa** | Elenco di chi ha chiesto di entrare in una riunione e aspetta l'host. |

## 4. Mappa dei casi d'uso

```plantuml
@startuml casi-uso
left to right direction
skinparam packageStyle rectangle
skinparam actorStyle awesome

actor Visitatore as V
actor Utente as U
actor Amico as A
actor "Host riunione" as H
actor "Partecipante\n(utente o ospite)" as P
actor Gestore as G

V <|-- U
U <|-- H

rectangle "Trillo Messenger" {
  package "Account" {
    usecase "Registrarsi" as UC1
    usecase "Accedere" as UC2
    usecase "Uscire / cancellare\nle chat dal dispositivo" as UC3
    usecase "Modificare nome, stato\ne messaggio personale" as UC4
  }
  package "Amicizie" {
    usecase "Creare link d'invito" as UC5
    usecase "Accettare invito\n(verifica impronta)" as UC6
    usecase "Verificare il numero\ndi sicurezza" as UC7
    usecase "Rimuovere amico" as UC8
  }
  package "Comunicazione 1:1" {
    usecase "Inviare messaggio" as UC9
    usecase "Mandare un trillo" as UC10
    usecase "Inviare vocale" as UC11
    usecase "Inviare / ricevere file" as UC12
    usecase "Chiamata o videochiamata" as UC13
    usecase "Cancellare cronologia" as UC14
  }
  package "Riunioni" {
    usecase "Creare riunione\ne invitare amici" as UC15
    usecase "Chiedere di entrare" as UC16
    usecase "Gestire sala d'attesa\n(ammetti / rifiuta / rimuovi)" as UC17
    usecase "Webcam, microfono,\nschermo, chat di gruppo" as UC18
  }
  usecase "Installare l'app (PWA)" as UC19
  usecase "Leggere note legali" as UC20
  usecase "Configurare e avviare\nil server" as UC21
}

V --> UC1
V --> UC2
V --> UC20
V --> UC19
U --> UC3
U --> UC4
U --> UC5
U --> UC6
U --> UC7
U --> UC8
U --> UC9
U --> UC10
U --> UC11
U --> UC12
U --> UC13
U --> UC14
UC9 -- A
UC13 -- A
UC12 -- A
H --> UC15
H --> UC17
P --> UC16
P --> UC18
H --> UC18
G --> UC21
@enduml
```

## 5. Requisiti funzionali

Legenda stato: ✅ presente su `main` · 🟡 su altro branch / non ancora su `main` · ⏳ previsto.

### 5.1 Account e profilo

| ID | Requisito | Stato |
|---|---|---|
| RF-01 | Registrazione con nome utente (3-32 caratteri `a-z 0-9 . _ -`, minuscolo), nome visualizzato (max 64) e password. | ✅ |
| RF-02 | La password **non lascia mai il browser**: al server arriva solo una chiave derivata. | ✅ |
| RF-03 | Alla registrazione il browser crea la coppia di chiavi dell'utente; la chiave privata viene salvata sul server **solo cifrata con la password**, così si può accedere da un altro dispositivo. | ✅ |
| RF-04 | Accesso con nome utente e password; dopo 30 tentativi in 15 minuti dallo stesso IP l'accesso viene bloccato temporaneamente. | ✅ |
| RF-05 | La sessione resta valida 30 giorni; riaprendo l'app non serve rifare l'accesso. | ✅ |
| RF-06 | Uscita semplice (le chat restano sul dispositivo) oppure **uscita con cancellazione** di tutte le chat locali. | ✅ |
| RF-07 | Modifica di nome visualizzato, messaggio personale (max 140) e stato; le modifiche arrivano subito agli amici e alle altre schede/dispositivi dello stesso utente. | ✅ |
| RF-08 | Stato **Invisibile**: l'utente usa l'app ma agli amici appare Offline. | ✅ |
| RF-09 | Una sola scheda attiva per browser: aprendo Trillo in un'altra scheda, quella vecchia va in pausa con il pulsante “Usa qui”. | ✅ |
| RF-10 | Dal menu si vede l'impronta della propria chiave pubblica. | ✅ |

### 5.2 Amicizie

| ID | Requisito | Stato |
|---|---|---|
| RF-11 | Non esiste ricerca di utenti: l'unico modo per diventare amici è un **link d'invito**. | ✅ |
| RF-12 | Il link è **monouso**, scade dopo **7 giorni** e contiene l'impronta della chiave di chi invita. Si può copiare o condividere con la condivisione nativa del telefono. | ✅ |
| RF-13 | Chi apre il link senza essere collegato vede un avviso; l'invito viene ripreso automaticamente dopo l'accesso o la registrazione. | ✅ |
| RF-14 | Prima di accettare, l'app **verifica** che la chiave ricevuta dal server corrisponda all'impronta del link; se non corrisponde mostra un avviso di possibile manomissione e non permette di accettare. | ✅ |
| RF-15 | Non si può accettare il proprio invito. | ✅ |
| RF-16 | Ogni amicizia ha un **numero di sicurezza** da confrontare di persona; la finestra mostra se la chiave è stata verificata tramite link. | ✅ |
| RF-17 | Se la chiave di un amico cambia, la chat mostra un avviso e una notifica (“trust on first use”). | ✅ |
| RF-18 | Rimozione di un amico: sparisce da entrambe le liste e non si possono più scambiare messaggi. | ✅ |

### 5.3 Lista amici e presenza

| ID | Requisito | Stato |
|---|---|---|
| RF-19 | Lista amici divisa in Online / Offline, con stato, messaggio personale, avatar con iniziali e contatore dei non letti. | ✅ |
| RF-20 | Ricerca nella lista amici. | ✅ |
| RF-21 | Suono e notifica quando un amico entra in linea. | ✅ |
| RF-22 | Indicatore di connessione al server e titolo della scheda con il numero di messaggi non letti. | ✅ |

### 5.4 Chat 1:1

| ID | Requisito | Stato |
|---|---|---|
| RF-23 | Finestre di chat **trascinabili e ridimensionabili** (più finestre aperte su desktop, schermo intero su telefono). | ✅ |
| RF-24 | Messaggi di testo con link cliccabili, selettore di emoji e conversione automatica delle emoticon (`:)` → 🙂, `<3` → ❤️, `(y)` → 👍…). | ✅ |
| RF-25 | Indicatore “sta scrivendo…”. | ✅ |
| RF-26 | Stati di consegna: `…` invio, `✓` inviato in diretta, `🕓` in coda sul server, `✓✓` consegnato al dispositivo dell'amico, `⚠️` non inviato. | ✅ |
| RF-27 | Messaggi, trilli, vocali e inviti a riunione arrivano anche se l'amico è **offline**: restano cifrati in coda sul server per massimo 14 giorni (max 500 elementi per destinatario). | ✅ |
| RF-28 | La cronologia è salvata **solo nel browser** (IndexedDB), separata per utente; si può cancellare per singola conversazione. | ✅ |
| RF-29 | All'arrivo di un messaggio: suono, finestra aperta in secondo piano (desktop), toast in app o notifica di sistema se la scheda è nascosta. | ✅ |
| RF-30 | Un messaggio già ricevuto non viene mostrato due volte (protezione da duplicati e replay). | ✅ |

### 5.5 Trilli, vocali e file

| ID | Requisito | Stato |
|---|---|---|
| RF-31 | **Trillo**: la finestra di chat e la finestra principale del destinatario tremano, suona e il telefono vibra. Massimo un trillo ogni 5 secondi. | ✅ |
| RF-32 | **Messaggi vocali** registrati dal microfono, fino a 2 minuti, con riproduzione nella chat. Funzionano anche offline (coda). | ✅ |
| RF-33 | **File** di qualsiasi tipo fino a **500 MB**, scelti o trascinati nella finestra. Il destinatario può accettare o rifiutare; barra di avanzamento su entrambi i lati. | ✅ |
| RF-34 | I file passano **solo in diretta**: se l'amico non è online l'invio non parte e compare un messaggio esplicativo. | ✅ |
| RF-35 | Anteprima di immagini, audio e video ricevuti; pulsante per salvare il file. | ✅ |

### 5.6 Chiamate 1:1

| ID | Requisito | Stato |
|---|---|---|
| RF-36 | Chiamata vocale o videochiamata con un amico online, dalla finestra di chat. | ✅ |
| RF-37 | Chi riceve può rispondere in video, **solo audio** o rifiutare; squillo e notifica se la scheda è nascosta. | ✅ |
| RF-38 | Microfono e videocamera disattivabili durante la chiamata; durata visibile. | ✅ |
| RF-39 | Una sola chiamata alla volta: chi è già occupato risponde automaticamente “occupato”. | ✅ |
| RF-40 | Senza risposta entro 45 secondi la chiamata si chiude (“non ha risposto” / “chiamata persa”). | ✅ |
| RF-41 | Ogni chiamata lascia una riga nella cronologia (terminata con durata, persa, rifiutata, interrotta…). | ✅ |

### 5.7 Riunioni via link

| ID | Requisito | Stato |
|---|---|---|
| RF-42 | Un utente crea una riunione da “👥 Riunione” o dalla chat; si apre una nuova scheda che **ospita** la riunione nel suo browser. | ✅ |
| RF-43 | Gli amici scelti ricevono il link come messaggio cifrato in chat (pulsante “Partecipa”); il link si può mandare a chiunque, anche senza account. | ✅ |
| RF-44 | Prima di entrare: anteprima della webcam, scelta del nome, microfono e webcam accesi/spenti. Senza webcam si entra solo audio, senza nulla si può solo guardare e scrivere. | ✅ |
| RF-45 | **Sala d'attesa**: l'host vede chi bussa (con `@nome` verificato per gli utenti Trillo, “Ospite” per gli altri) e può far entrare o rifiutare; opzione “Fai entrare tutti senza chiedere”. | ✅ |
| RF-46 | Chi non conosce il segreto del link viene respinto automaticamente. | ✅ |
| RF-47 | Griglia delle webcam, microfono/webcam on/off con stato visibile a tutti, **condivisione dello schermo**, chat di gruppo non salvata, elenco partecipanti. | ✅ |
| RF-48 | L'host può rimuovere un partecipante; se l'host chiude la scheda la riunione termina per tutti (con conferma prima di chiudere). | ✅ |
| RF-49 | Massimo **8 persone** host compreso. | ✅ |
| RF-50 | Per ospitare una riunione bisogna aver fatto l'accesso a Trillo in quel browser. | ✅ |

### 5.8 App, notifiche e informazioni legali

| ID | Requisito | Stato |
|---|---|---|
| RF-51 | Installabile come app (manifest + service worker), si apre anche con rete instabile (shell in cache). | ✅ |
| RF-52 | Notifiche del sistema operativo quando la scheda è aperta ma nascosta (permesso chiesto con un pulsante). | ✅ |
| RF-53 | **Notifiche push** anche ad app chiusa, per messaggi e chiamate. | 🟡 in lavorazione sul PC di Marco, non su `main` |
| RF-54 | Pagina **Note legali e privacy** (`legal.html`) raggiungibile da accesso, app e riunioni: titolare, regole d'uso, informativa GDPR, limiti di sicurezza. | 🟡 branch `note-legali` |
| RF-55 | Suoni sintetizzati al volo (messaggio, trillo, squillo, ingresso in linea, fine chiamata). | ✅ |

## 6. Casi d'uso principali

### UC-06 · Diventare amici tramite link

**Attori:** Utente A (invita), Utente B (riceve). **Precondizione:** A è collegato.

1. A preme “Aggiungi amico”: l'app genera un link monouso con l'impronta della chiave di A.
2. A manda il link a B con un canale qualsiasi (WhatsApp, email, di persona…).
3. B apre il link. Se non è collegato, si registra o accede; l'invito resta in sospeso.
4. L'app di B chiede al server il profilo di chi ha invitato e confronta la chiave con l'impronta del link.
5. Se coincide mostra “✓ Impronta della chiave verificata” e il pulsante **Accetta**.
6. B accetta: il server registra l'amicizia e cancella l'invito; entrambi vedono comparire l'altro in lista.

**Alternative:** link scaduto o già usato → “Invito non valido o scaduto”. Impronta diversa → avviso di manomissione, niente pulsante Accetta. Link proprio → “Questo è un tuo invito”.

### UC-09 · Mandare un messaggio

1. L'utente scrive e invia; il messaggio compare subito con `…`.
2. Se c'è il canale diretto con l'amico, parte in P2P → `✓`.
3. Altrimenti passa dal server già cifrato → `🕓` se l'amico è offline (resta in coda).
4. Quando il dispositivo dell'amico lo riceve e lo salva, manda una conferma → `✓✓`.
5. Se né P2P né server sono raggiungibili → `⚠️ non inviato`.

```plantuml
@startuml stati-messaggio
title Stati di un messaggio in uscita (testo, trillo, vocale, invito riunione)
[*] --> sending : l'utente invia
sending --> sent : consegnato sul canale P2P
sending --> queued : accettato dal server\n(relay-stored)
sending --> failed : nessun canale disponibile\no coda piena
sent --> delivered : ack dal destinatario
queued --> delivered : ack dal destinatario
delivered --> [*]
failed --> [*]
@enduml
```

### UC-12 · Inviare un file

1. A trascina un file nella chat (o lo sceglie). Se B non è online o il file supera 500 MB, l'app lo spiega e si ferma.
2. B vede la scheda del file con nome e dimensione e i pulsanti **Accetta** / **Rifiuta**.
3. Se B accetta, il file passa in diretta a pezzi, con avanzamento su entrambi i lati.
4. A fine trasferimento B vede l'anteprima e il pulsante “⬇ Salva”.

```plantuml
@startuml stati-file
title Stati di un trasferimento file
[*] --> offered : A offre il file
offered --> rejected : B rifiuta
offered --> sending : B accetta (lato A)
offered --> receiving : B accetta (lato B)
sending --> done : ultimo pezzo inviato
receiving --> done : ricevuti tutti i byte
offered --> failed : canale P2P chiuso
sending --> failed : canale P2P chiuso
receiving --> failed : canale P2P chiuso
done --> [*]
rejected --> [*]
failed --> [*]
@enduml
```

### UC-13 · Chiamata o videochiamata

1. A preme 📞 o 📹 nella chat con B (B deve essere online e il canale diretto aperto).
2. A concede microfono/webcam; B sente lo squillo e vede “ti sta chiamando”.
3. B risponde (video o solo audio) o rifiuta. Se non risponde entro 45 s la chiamata si chiude.
4. Durante la chiamata entrambi possono spegnere microfono e webcam e vedono la durata.
5. Chi chiude manda “fine chiamata”; nella cronologia resta una riga con l'esito.

```plantuml
@startuml stati-chiamata
title Ciclo di vita di una chiamata 1:1
[*] --> ringing : invite (uscente)\no ricevuto invite (entrante)
ringing --> connecting : B accetta\n(acquisizione media)
connecting --> active : media pronti, accept inviato
ringing --> active : (lato A) arriva accept
ringing --> [*] : rifiutata / occupato /\nnessuna risposta / annullata
active --> [*] : end / connessione persa
@enduml
```

### UC-15/16/17 · Riunione via link

1. L'host crea la riunione e sceglie quali amici invitare; si apre la scheda della riunione.
2. Ogni invitato (o chiunque abbia il link) apre il link, sceglie il nome e preme “Chiedi di entrare”.
3. L'host sente uno squillo e vede la richiesta nella sala d'attesa: **Fai entrare** o **Rifiuta**.
4. Chi entra vede e sente tutti gli altri; la chat è comune.
5. L'host può rimuovere chiunque; quando chiude la scheda la riunione finisce per tutti.

```plantuml
@startuml attivita-riunione
title Ingresso in una riunione (punto di vista del partecipante)
start
:Apre il link /meet.html#stanza.segreto;
if (Link ben formato?) then (no)
  :“Link della riunione non valido”;
  stop
endif
:Anteprima webcam, scelta nome e media;
:Chiedi di entrare;
if (Riunione attiva sul server?) then (no)
  :“L'host deve avere la pagina aperta”;
  stop
endif
if (Il segreto del link è corretto?) then (no)
  :Respinto automaticamente;
  stop
endif
:Sala d'attesa;
if (L'host fa entrare?) then (sì)
  if (Meno di 8 persone?) then (sì)
    :Collegamento diretto con l'host;
    :Dentro la riunione\n(griglia, chat, schermo);
  else (no)
    :“Riunione piena”;
    stop
  endif
else (no)
  :“L'host non ti ha fatto entrare”;
  stop
endif
:Esce, viene rimosso o l'host chiude;
stop
@enduml
```

## 7. Requisiti non funzionali

| ID | Area | Requisito |
|---|---|---|
| RNF-01 | Riservatezza | Il server non riceve mai testo in chiaro di messaggi, vocali, file, chiamate o riunioni. Conserva solo i dati elencati in [analisi tecnica §5.3](analisi-tecnica.md#53-modello-dati-del-server). |
| RNF-02 | Integrità | Ogni messaggio cifrato è legato a mittente e destinatario; i segnali WebRTC sono autenticati, quindi il server non può inserirsi nelle connessioni dirette. |
| RNF-03 | Minimizzazione | La coda offline si svuota alla consegna (max 14 giorni); inviti max 7 giorni; sessioni 30 giorni; stanze delle riunioni solo in memoria. |
| RNF-04 | Sicurezza web | HTTPS obbligatorio in produzione; CSP restrittiva, nessuna risorsa di terze parti, nessuna libreria lato client. |
| RNF-05 | Portabilità | Funziona su Chrome/Edge, Firefox e Safari recenti, desktop e mobile, con WebRTC, WebCrypto e IndexedDB. |
| RNF-06 | Risorse | Il server deve girare su hardware piccolo (Raspberry Pi): una sola dipendenza (`ws`), dati in un file JSON. |
| RNF-07 | Scalabilità | Pensato per una cerchia di amici. Riunioni fino a 8 persone, limitate dalla banda in upload dell'host. |
| RNF-08 | Usabilità | Interfaccia in italiano, adattiva (finestre su desktop, schermo intero su telefono), installabile. |
| RNF-09 | Raggiungibilità | Dietro NAT restrittivi serve un server TURN configurabile (`ICE_SERVERS`). |

## 8. Limiti noti

- **Forward secrecy assente**: la chiave di ogni amicizia è statica (passo successivo: Double Ratchet).
- **Più dispositivi**: si può accedere da più dispositivi, ma ognuno ha la sua cronologia.
- **Cronologia locale non cifrata a riposo** con la password (è protetta solo da browser e sistema operativo).
- **Metadati visibili al server**: chi è amico di chi, quando si è online, quando e quanto pesano i messaggi in coda.
- **Riunioni**: l'host decifra e inoltra i flussi di tutti; con la scheda dell'host chiusa la riunione finisce.
- File e chiamate richiedono che entrambi siano online.

## 9. Parti non ancora su `main`

Al momento della stesura (5/12/2026) alcune funzioni sono sviluppate altrove e questo documento le riporta come 🟡:

| Funzione | Dove si trova | Effetto sulla documentazione |
|---|---|---|
| Pagina **Note legali e privacy** | branch `note-legali` (commit `6d8922b`) | descritta in RF-54 in base al branch |
| **PWA con percorsi relativi e notifiche push** | commit locale sul PC di Marco, non ancora pushato | RF-53 e il flusso push in analisi tecnica §12.1 sono indicativi, da riallineare al codice |
| **Configurazione di deploy** (nginx, servizio systemd, logrotate sul Raspberry) | solo sul Raspberry, non nel repository | l'analisi tecnica §11 descrive l'architettura di deploy attesa con una configurazione d'esempio |
