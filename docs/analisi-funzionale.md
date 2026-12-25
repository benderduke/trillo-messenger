# Trillo Messenger · Analisi funzionale

| | |
|---|---|
| **Versione documentata** | branch `main` al 22 dicembre 2026 (PR 1-8: app installabile e notifiche, note legali, crittografia post-quantistica, gruppi e ricerca, riunioni fino a 12 persone, più dispositivi, server Rust, notifiche di gruppo) |
| **Data** | 22 dicembre 2026 |
| **Documento collegato** | [Analisi tecnica](analisi-tecnica.md) |

> I diagrammi sono scritti in PlantUML. Si vedono con l'estensione PlantUML di VS Code / IntelliJ, con `java -jar plantuml.jar docs/*.md` oppure incollandoli su <https://www.plantuml.com/plantuml>.

---

## 1. Scopo e visione

Trillo Messenger è un **messenger web in stile anni 2000** (lista amici, stati, messaggio personale, finestre di chat, i “trilli” che fanno tremare la finestra) costruito con i criteri di privacy di oggi:

- tutto ciò che si scrive, si dice o si invia è **cifrato end-to-end**, con una chiave **ibrida classica + post-quantistica**: il server non può leggerlo, e chi registra il traffico oggi non potrà decifrarlo nemmeno con un futuro computer quantistico;
- le conversazioni **restano solo sui dispositivi** di chi le fa: il server non ha cronologia;
- chat, file e chiamate viaggiano **direttamente tra i browser** (peer-to-peer) quando entrambi sono online; altrimenti i messaggi passano dal server già cifrati;
- si diventa amici **solo tramite link d'invito monouso**: non esiste ricerca utenti né rubrica pubblica;
- è una **PWA**: si usa dal browser e si installa su desktop e telefono, con **notifiche push**, senza passare da uno store.

Il progetto è personale e non commerciale, pensato per amici e conoscenti e ospitato su un server domestico (Raspberry Pi dietro nginx, nella sottocartella `/trillo/`). Una scelta di fondo, decisa dal gestore: **nessun server multimediale**, audio e video restano nei browser.

## 2. Attori

| Attore | Descrizione |
|---|---|
| **Visitatore** | Chi apre l'app senza account. Può registrarsi, accedere, leggere le note legali o aprire un link d'invito (che resta in attesa fino all'accesso). |
| **Utente** | Persona registrata e collegata, anche da più dispositivi insieme. Gestisce profilo, amici, chat, gruppi, chiamate e riunioni. |
| **Amico** | Un altro utente con cui esiste un'amicizia. È l'unico con cui si possono scambiare messaggi diretti, segnali e presenza. |
| **Proprietario di gruppo** | Utente che ha creato un gruppo: ne decide nome e membri e ne distribuisce le chiavi. Deve essere amico di tutti i membri. |
| **Membro di gruppo** | Utente che fa parte di un gruppo; può scrivere anche a membri che non sono suoi amici. |
| **Host di riunione** | Utente che crea una riunione. Il suo browser la ospita: fa entrare gli altri e inoltra audio, video, chat e lavagna. |
| **Partecipante di riunione** | Chiunque abbia il link della riunione: un utente Trillo (identificato come `@nome`) o un **ospite** senza account. |
| **Gestore del servizio** | Chi amministra il server (avvio, aggiornamenti, log, cancellazione account su richiesta). È anche titolare del trattamento dei dati. Non ha accesso ai contenuti. |

## 3. Glossario

| Termine | Significato |
|---|---|
| **Trillo** | “Scossone” mandato a un amico: la sua finestra trema, suona e il telefono vibra. |
| **Messaggio personale** | Frase breve (max 140 caratteri) mostrata sotto il nome nella lista amici. |
| **Stato** | Online, Occupato, Torno subito, Invisibile (per gli altri appare Offline). Gli amici vedono anche “app in background” quando l'app del telefono è nascosta. |
| **Link d'invito** | `…/#invite=<token>.<impronta>`: crea un'amicizia, vale una volta sola, scade dopo 7 giorni. |
| **Impronta** | Riassunto della chiave pubblica di un utente; nel link d'invito permette di verificare che il server non abbia sostituito la chiave. |
| **Numero di sicurezza** | Sei gruppi di cinque cifre, uguali sui due dispositivi di un'amicizia, da confrontare a voce. |
| **🛡️ PQ** | Indicatore che la conversazione usa la chiave ibrida post-quantistica (P-256 + ML-KEM-768). |
| **Coda offline** | Messaggi già cifrati che il server tiene per chi non è connesso e cancella alla consegna (max 14 giorni). |
| **P2P / collegamento diretto** | Connessione WebRTC tra due browser; con un amico ce n'è una per ciascun suo dispositivo. |
| **Epoca di gruppo** | Versione della chiave di un gruppo: cambia a ogni modifica di nome o membri. |
| **Busta** | La chiave di un'epoca cifrata per un singolo membro. |
| **Sala d'attesa** | Elenco di chi ha chiesto di entrare in una riunione e aspetta l'host. |
| **Notifica push** | Avviso del sistema operativo che arriva anche con l'app chiusa; dice solo *chi* e *che cosa*, mai il testo. |

## 4. Mappa dei casi d'uso

```plantuml
@startuml casi-uso
!pragma layout smetana
left to right direction
skinparam packageStyle rectangle
skinparam actorStyle awesome

actor Visitatore as V
actor Utente as U
actor "Proprietario\ndi gruppo" as O
actor "Host riunione" as H
actor "Partecipante\n(utente o ospite)" as P
actor Gestore as G

V <|-- U
U <|-- O
U <|-- H

rectangle "Trillo Messenger" {
  package "Account e app" {
    usecase "Registrarsi / accedere" as UC1
    usecase "Usare più dispositivi" as UC2
    usecase "Installare l'app e\nattivare le notifiche" as UC3
    usecase "Leggere note legali" as UC4
    usecase "Modificare nome, stato\ne messaggio personale" as UC5
  }
  package "Amicizie" {
    usecase "Invitare con un link" as UC6
    usecase "Accettare invito\n(verifica impronta)" as UC7
    usecase "Verificare il numero\ndi sicurezza" as UC8
    usecase "Rimuovere amico" as UC9
  }
  package "Comunicazione 1:1" {
    usecase "Messaggi, trilli,\nvocali, reazioni" as UC10
    usecase "Inviare / ricevere file" as UC11
    usecase "Chiamata o videochiamata" as UC12
  }
  package "Gruppi" {
    usecase "Creare e modificare\nun gruppo" as UC13
    usecase "Scrivere nel gruppo" as UC14
    usecase "Uscire dal gruppo" as UC15
  }
  usecase "Cercare nei messaggi" as UC16
  package "Riunioni" {
    usecase "Creare riunione\ne invitare" as UC17
    usecase "Chiedere di entrare" as UC18
    usecase "Gestire sala d'attesa,\nmani alzate, rimozioni" as UC19
    usecase "Webcam, schermo, chat,\nlavagna, alzata di mano" as UC20
  }
  usecase "Aggiornare e\nmantenere il server" as UC21
}

V --> UC1
V --> UC3
V --> UC4
U --> UC2
U --> UC5
U --> UC6
U --> UC7
U --> UC8
U --> UC9
U --> UC10
U --> UC11
U --> UC12
U --> UC14
U --> UC15
U --> UC16
O --> UC13
H --> UC17
H --> UC19
P --> UC18
P --> UC20
G --> UC21
@enduml
```

## 5. Requisiti funzionali

Legenda: ✅ presente su `main`.

### 5.1 Account, profilo e dispositivi

| ID | Requisito | Stato |
|---|---|---|
| RF-01 | Registrazione con nome utente (3-32 caratteri `a-z 0-9 . _ -`, minuscolo), nome visualizzato (max 64) e password. | ✅ |
| RF-02 | La password **non lascia mai il browser**: al server arriva solo una chiave derivata. | ✅ |
| RF-03 | Alla registrazione il browser crea le chiavi dell'utente (classica P-256 e post-quantistica ML-KEM-768); la parte privata è salvata sul server **solo cifrata con la password**, così si può accedere da un altro dispositivo. | ✅ |
| RF-04 | Gli account creati prima della crittografia post-quantistica vengono aggiornati in automatico al primo accesso con la password, senza perdere amici né cronologia. | ✅ |
| RF-05 | Massimo 30 tentativi di accesso ogni 15 minuti per **indirizzo IP**, anche dietro il reverse proxy. | ✅ |
| RF-06 | La sessione resta valida 30 giorni; riaprendo l'app non serve rifare l'accesso. | ✅ |
| RF-06b | **Avvio senza server**: su un dispositivo già usato l'app si apre, sblocca le chiavi e mostra amici, gruppi e cronologia anche se il server non risponde, poi si ricollega da sola. Testi, vocali, trilli e file di gruppo scritti senza server restano in attesa (⏳) e partono da soli, in ordine, al ritorno del server. Non si può accedere da un dispositivo nuovo. | ✅ |
| RF-07 | Uscita semplice (le chat restano sul dispositivo) oppure uscita con **cancellazione** delle chat locali. | ✅ |
| RF-08 | Modifica di nome visualizzato, messaggio personale (max 140) e stato; le modifiche arrivano subito agli amici e agli altri dispositivi dell'utente. Con lo stato **Invisibile** agli amici si appare Offline. | ✅ |
| RF-09 | **Più dispositivi insieme**: lo stesso utente può essere online da telefono e PC; messaggi, file e chiamate degli amici arrivano a tutti i dispositivi collegati. Ogni dispositivo ha la propria cronologia. | ✅ |
| RF-10 | Una sola scheda attiva per browser: aprendo Trillo in un'altra scheda, quella vecchia va in pausa con il pulsante “Usa qui”. | ✅ |
| RF-11 | Dal menu si vedono l'impronta della propria chiave e le istruzioni per installare l'app e attivare le notifiche sul dispositivo in uso. | ✅ |

### 5.2 Amicizie e verifica

| ID | Requisito | Stato |
|---|---|---|
| RF-12 | Non esiste ricerca di utenti: l'unico modo per diventare amici è un **link d'invito**, monouso, valido 7 giorni, con l'impronta della chiave di chi invita. Si può copiare o condividere con la condivisione nativa. | ✅ |
| RF-13 | Chi apre il link senza essere collegato vede un avviso; l'invito viene ripreso dopo l'accesso o la registrazione. | ✅ |
| RF-14 | Prima di accettare, l'app **verifica** l'impronta; se non coincide avvisa di una possibile manomissione e non permette di accettare. Non si può accettare il proprio invito. | ✅ |
| RF-15 | Ogni amicizia ha un **numero di sicurezza** da confrontare di persona; se la chiave di un amico cambia, la chat mostra un avviso. | ✅ |
| RF-16 | Quando entrambi gli amici hanno la chiave post-quantistica, la conversazione passa da sola alla **chiave ibrida** e mostra **🛡️ PQ**. Da quel momento i messaggi solo classici di quell'amico vengono rifiutati (niente “downgrade”). | ✅ |
| RF-17 | Rimozione di un amico: sparisce da entrambe le liste; chi viene rimosso esce anche dai gruppi gestiti dall'altro. | ✅ |

### 5.3 Lista amici e presenza

| ID | Requisito | Stato |
|---|---|---|
| RF-18 | Lista divisa in **Gruppi / Online / Offline**, con stato, messaggio personale, avatar con iniziali e contatore dei non letti. | ✅ |
| RF-19 | Indicazione “app in background” per gli amici che hanno Trillo nascosto sul telefono. | ✅ |
| RF-20 | Suono e avviso quando un amico entra in linea; indicatore di connessione al server; titolo della scheda e badge dell'icona con i non letti. | ✅ |

### 5.4 Chat a due

| ID | Requisito | Stato |
|---|---|---|
| RF-21 | Finestre di chat **trascinabili e ridimensionabili** (più finestre su desktop, schermo intero su telefono). | ✅ |
| RF-22 | Messaggi di testo con link cliccabili, selettore di emoji e conversione delle emoticon (`:)` → 🙂, `<3` → ❤️, `(y)` → 👍…). Indicatore “sta scrivendo…”. | ✅ |
| RF-23 | Stati di consegna: `…` invio, `✓` inviato in diretta, `🕓` in coda sul server, `✓✓` consegnato, `⚠️` non inviato. | ✅ |
| RF-24 | Messaggi, trilli, vocali, reazioni e inviti a riunione arrivano anche se l'amico è **offline** o ha l'app in background: restano cifrati in coda sul server (max 14 giorni, 500 elementi per destinatario). | ✅ |
| RF-25 | **Reazioni** 👍 ❤️ 😂 😮 😢 🙏 ai messaggi, nelle chat a due e nei gruppi. | ✅ |
| RF-25b | **Cancellazione** 🗑: chi ha scritto un messaggio, vocale o file può eliminarlo per tutti (nelle chat a due e nei gruppi) o solo per sé; chi l'ha ricevuto lo elimina solo dalla propria chat, su quel dispositivo. Il contenuto sparisce dall'archivio e al suo posto resta “Messaggio eliminato”. Senza server la richiesta è conservata e parte al ritorno. Non può togliere ciò che l'altro ha già salvato o copiato. | ✅ |
| RF-26 | **Trillo**: la finestra del destinatario trema, suona e il telefono vibra. Massimo uno ogni 5 secondi. | ✅ |
| RF-27 | **Messaggi vocali** fino a 2 minuti. | ✅ |
| RF-28 | Cronologia salvata **solo nel browser**, separata per utente; si può cancellare per conversazione. Un messaggio già ricevuto non viene mostrato due volte. | ✅ |

### 5.5 File

| ID | Requisito | Stato |
|---|---|---|
| RF-29 | Nelle chat a due, file di qualsiasi tipo fino a **500 MB**, scelti o trascinati; il destinatario accetta o rifiuta; avanzamento su entrambi i lati. Passano **solo in diretta**: se l'amico non è collegato il file resta in attesa e viene proposto appena entrambi hanno l'app aperta. | ✅ |
| RF-30 | Nei gruppi, file fino a **2 MB**, che passano cifrati dalla coda del server (arrivano anche a chi è offline). | ✅ |
| RF-31 | Anteprima di immagini, audio e video; pulsante per salvare il file. | ✅ |

### 5.6 Gruppi

| ID | Requisito | Stato |
|---|---|---|
| RF-32 | Da “👪 Gruppo” si sceglie un nome e alcuni amici (da 2 a 50 persone; massimo 100 gruppi per proprietario). | ✅ |
| RF-33 | Nel gruppo si scrivono messaggi, vocali, file e reazioni, anche tra membri che non sono amici fra loro; sopra ogni messaggio compare il nome di chi l'ha scritto. | ✅ |
| RF-34 | Solo il proprietario modifica nome e membri; gli altri possono uscire. Se esce il proprietario il gruppo viene chiuso. | ✅ |
| RF-35 | Ogni modifica di membri o nome genera una **chiave nuova**: chi esce non legge i messaggi successivi. Quando qualcuno esce da solo, il proprietario cambia chiave in automatico appena è online. | ✅ |
| RF-36 | Il server non conosce il **nome del gruppo**. Se il server aggiungesse qualcuno di nascosto, quella persona non riceverebbe la chiave e la finestra di info lo segnalerebbe. | ✅ |
| RF-37 | Un dispositivo nuovo o rimasto offline ritrova le chiavi del gruppo (ultime 5 epoche) e i messaggi in coda. | ✅ |
| RF-38 | Notifica push per messaggi, file e vocali di gruppo quando l'app non è davanti: mostra il nome del gruppo (letto dal dispositivo, il server non lo conosce) e chi ha scritto; il tocco apre la chat del gruppo. Le reazioni non notificano. | ✅ |

### 5.7 Ricerca

| ID | Requisito | Stato |
|---|---|---|
| RF-39 | “🔍 Messaggi” (oppure **Ctrl+K**, o Invio nella casella degli amici) cerca in tutte le conversazioni, gruppi compresi; 🔍 dentro una chat cerca solo lì. | ✅ |
| RF-40 | Trova testi, nomi dei file, vocali e link, senza badare a maiuscole e accenti, con filtri per tipo e conversazione; un clic apre la chat sul messaggio, anche se è vecchio. | ✅ |
| RF-41 | La ricerca avviene **solo sul dispositivo**: ognuno trova ciò che ha ricevuto lui. | ✅ |

### 5.8 Chiamate a due

| ID | Requisito | Stato |
|---|---|---|
| RF-42 | Chiamata vocale o videochiamata con un amico online; squillano **tutti i suoi dispositivi**, risponde uno e gli altri smettono. | ✅ |
| RF-43 | Chi riceve può rispondere in video, **solo audio** o rifiutare. Microfono e videocamera disattivabili, durata visibile. | ✅ |
| RF-44 | Se l'amico ha l'app **in background** sul telefono, la chiamata lo avvisa con una notifica urgente e aspetta fino a 45 secondi che apra l'app. Se non ha attivato le notifiche, chi chiama lo sa subito. | ✅ |
| RF-45 | Una sola chiamata alla volta (risposta automatica “occupato”); senza risposta in 45 s la chiamata si chiude; ogni chiamata lascia una riga in cronologia. | ✅ |
| RF-46 | Durante chiamate e riunioni lo schermo resta acceso (dove il browser lo permette). | ✅ |

### 5.9 Riunioni via link

| ID | Requisito | Stato |
|---|---|---|
| RF-47 | Un utente crea una riunione da “👥 Riunione” o dalla chat; si apre una nuova scheda che la **ospita** nel suo browser. Per ospitare bisogna aver fatto l'accesso. | ✅ |
| RF-48 | Gli amici scelti ricevono il link cifrato in chat; il link si può mandare a chiunque, anche senza account. | ✅ |
| RF-49 | Prima di entrare: anteprima, nome, microfono e webcam accesi/spenti. Senza webcam si entra solo audio, senza nulla si può guardare e scrivere. | ✅ |
| RF-50 | **Sala d'attesa** con ammetti/rifiuta, opzione “Fai entrare tutti senza chiedere”, rimozione di un partecipante. Chi non conosce il segreto del link viene respinto in automatico. | ✅ |
| RF-51 | Griglia delle webcam, stato di microfono e webcam visibile a tutti, riquadro evidenziato per **chi sta parlando**, chat di gruppo non salvata, elenco partecipanti. | ✅ |
| RF-52 | **✋ Alzata di mano** (anche Alt+H): coda in ordine di alzata, avviso agli altri; l'host può abbassare la mano di chiunque. | ✅ |
| RF-53 | **🖍️ Lavagna condivisa**: colori, spessori, gomma, annulla il proprio ultimo tratto, salva in PNG; solo l'host cancella tutto; chi entra dopo vede ciò che è già disegnato. | ✅ |
| RF-54 | **🖥️ Condivisione dello schermo**, anche senza webcam: lo schermo va in evidenza al centro. Clic su un riquadro = in evidenza, doppio clic = schermo intero. | ✅ |
| RF-55 | Massimo **12 persone** host compreso. Fino a 6 l'host inoltra tutti i video; oltre, inoltra l'audio di tutti e il video di 4 persone (chi condivide lo schermo e chi ha parlato per ultimo); gli altri appaiono con l'avatar. | ✅ |
| RF-56 | Se l'host chiude la scheda la riunione termina per tutti (con conferma prima di chiudere). | ✅ |

### 5.10 App, notifiche e informazioni legali

| ID | Requisito | Stato |
|---|---|---|
| RF-57 | **Installabile** su Android, iPhone/iPad (Safari → “Aggiungi alla schermata Home”) e desktop, con icone normali e maskable; si apre anche con rete instabile. Funziona anche in una sottocartella del sito (`/trillo/`). | ✅ |
| RF-58 | **Notifiche push** con l'app chiusa per messaggi, trilli, vocali, inviti alle riunioni e chiamate nelle conversazioni a due. Dicono solo chi e che cosa; arrivano solo se nessuna finestra dell'utente è in primo piano. Toccandole si apre la chat giusta. | ✅ |
| RF-59 | **Telefono in background**: dopo 15 secondi di app nascosta (senza chiamate o file in corso) il telefono chiude i collegamenti diretti e gli amici passano al server con notifica, così non si perde nulla; al ritorno l'app si ricollega subito. | ✅ |
| RF-60 | Pagina **Note legali e privacy** (`legal.html`) raggiungibile da accesso, app e riunioni: titolare, regole d'uso, informativa GDPR con tabella dei dati e dei tempi di conservazione, limiti reali di sicurezza. | ✅ |
| RF-61 | Suoni sintetizzati al volo (messaggio, trillo, squillo, ingresso in linea, fine chiamata). | ✅ |

## 6. Casi d'uso principali

### UC-07 · Diventare amici tramite link

1. A preme “Aggiungi amico” e manda il link a B con un canale qualsiasi.
2. B apre il link; se non è collegato accede o si registra, e l'invito resta in sospeso.
3. L'app di B confronta la chiave che le dà il server con l'impronta del link: se coincide mostra “✓ Impronta verificata” e **Accetta**.
4. B accetta: il server registra l'amicizia e cancella l'invito; entrambi vedono l'altro in lista.
5. Subito dopo le due app si scambiano in automatico i segreti post-quantistici; quando ci sono entrambi la chat mostra **🛡️ PQ**.

**Alternative:** link scaduto o già usato → “Invito non valido o scaduto”. Impronta diversa → avviso di manomissione, niente Accetta.

### UC-10 · Mandare un messaggio

1. L'utente scrive e invia; il messaggio compare con `…`.
2. Se tutti i dispositivi online dell'amico sono collegati in diretta, parte in P2P → `✓`.
3. Altrimenti passa (anche) dal server già cifrato → `🕓`; se l'amico non ha l'app davanti riceve una notifica push.
4. Quando un dispositivo dell'amico lo riceve e lo salva, manda una conferma → `✓✓`.
5. Se né P2P né server sono raggiungibili → `⚠️ non inviato`.

```plantuml
@startuml stati-messaggio
!pragma layout smetana
title Stati di un messaggio in uscita (chat a due)
[*] --> sending : l'utente invia
sending --> sent : consegnato in P2P
sending --> queued : accettato dal server\n(relay-stored)
sending --> failed : nessun canale disponibile\no coda piena
sent --> delivered : ack dal destinatario
queued --> delivered : ack dal destinatario
delivered --> [*]
failed --> [*]
@enduml
```

Nei gruppi gli stati sono solo `…`, `✓` (il server l'ha messo in coda per tutti) e `⚠️`.

### UC-11 · Inviare un file a un amico

```plantuml
@startuml stati-file
!pragma layout smetana
title Stati di un trasferimento file (chat a due)
[*] --> offered : A offre il file
offered --> rejected : B rifiuta
offered --> sending : B accetta (lato A)
offered --> receiving : B accetta (lato B)
sending --> done : ultimo pezzo inviato
receiving --> done : ricevuti tutti i byte
offered --> failed : collegamento diretto perso
sending --> failed : collegamento diretto perso
receiving --> failed : collegamento diretto perso
done --> [*]
rejected --> [*]
failed --> [*]
@enduml
```

### UC-12 · Chiamata verso un amico con il telefono in background

1. A preme 📞 o 📹. Se B ha l'app in background, A chiede al server di farlo squillare con una notifica urgente.
2. Se B non ha attivato le notifiche, A lo vede subito e la chiamata non parte.
3. B tocca la notifica e apre Trillo: il collegamento diretto si ricrea e la chiamata suona su B.
4. Se B non apre l'app entro 45 s, A vede “non ha aperto l'app in tempo”.

```plantuml
@startuml stati-chiamata
!pragma layout smetana
title Ciclo di vita di una chiamata a due
[*] --> waking : B in background\n(notifica urgente)
waking --> ringing : B apre l'app,\nP2P ricreato
waking --> [*] : niente notifiche /\nnon apre in 45 s
[*] --> ringing : B collegato in diretta
ringing --> connecting : un dispositivo di B accetta\n(acquisizione media)
connecting --> active : media pronti
ringing --> [*] : rifiutata / occupato /\nnessuna risposta / annullata
active --> [*] : fine / connessione persa
@enduml
```

### UC-13/14 · Creare un gruppo e scriverci

1. Il proprietario sceglie nome e amici; l'app crea una chiave e una busta cifrata per ogni membro (e per i propri altri dispositivi).
2. Il server registra membri e buste e avvisa tutti; ogni membro apre la propria busta e vede il gruppo con il suo nome.
3. Un membro scrive: il messaggio, cifrato con la chiave del gruppo, va in coda sul server con una copia per ciascun altro membro.
4. Se il proprietario cambia nome o membri c'è una chiave nuova; chi è stato tolto non riceve più nulla.

```plantuml
@startuml attivita-gruppo
!pragma layout smetana
title Uscita di un membro da un gruppo
start
:Il membro preme "Esci dal gruppo";
:Il server lo toglie dai membri\ne smette di consegnargli i messaggi;
if (Era il proprietario?) then (sì)
  :Gruppo chiuso per tutti;
  stop
endif
if (Restano almeno 2 persone?) then (no)
  :Gruppo chiuso;
  stop
endif
:Il gruppo viene segnato "da ricifrare";
:Gli altri continuano con la chiave attuale;
:Il proprietario torna online;
:Nuova chiave e nuove buste\nsolo per chi è rimasto;
stop
@enduml
```

### UC-17/18/19 · Riunione via link

```plantuml
@startuml attivita-riunione
!pragma layout smetana
title Ingresso in una riunione (punto di vista del partecipante)
start
:Apre il link .../meet.html#stanza.segreto;
if (Link ben formato?) then (no)
  :"Link della riunione non valido";
  stop
endif
:Anteprima webcam, nome e media;
:Chiedi di entrare;
if (Riunione attiva sul server?) then (no)
  :"L'host deve avere la pagina aperta";
  stop
endif
if (Il segreto del link è corretto?) then (no)
  :Respinto automaticamente;
  stop
endif
:Sala d'attesa;
if (L'host fa entrare?) then (sì)
  if (Meno di 12 persone?) then (sì)
    :Collegamento diretto con l'host;
    :Dentro la riunione\n(griglia, chat, lavagna, mano, schermo);
  else (no)
    :"Riunione piena";
    stop
  endif
else (no)
  :"L'host non ti ha fatto entrare";
  stop
endif
:Esce, viene rimosso o l'host chiude;
stop
@enduml
```

## 7. Requisiti non funzionali

| ID | Area | Requisito |
|---|---|---|
| RNF-01 | Riservatezza | Il server non riceve mai il contenuto di messaggi, vocali, file, chiamate, riunioni, né i nomi dei gruppi. Conserva solo i dati elencati in [analisi tecnica §5.3](analisi-tecnica.md#53-modello-dati-del-server). |
| RNF-02 | Resistenza futura | Le chiavi delle conversazioni sono ibride P-256 + ML-KEM-768: restano sicure finché regge almeno uno dei due algoritmi. |
| RNF-03 | Integrità | Ogni messaggio cifrato è legato a mittente, destinatario (o gruppo ed epoca) e versione; i segnali WebRTC sono autenticati, quindi il server non può inserirsi nelle connessioni dirette. |
| RNF-04 | Minimizzazione | Coda offline svuotata alla consegna (max 14 giorni); inviti 7 giorni; sessioni 30 giorni; log del web server 1 mese; stanze delle riunioni solo in memoria. |
| RNF-05 | Sicurezza web | HTTPS obbligatorio; CSP restrittiva; nessuna risorsa di terze parti caricata a runtime (la libreria post-quantistica è inclusa nei file dell'app). |
| RNF-06 | Risorse | Il server gira su un Raspberry Pi: un unico eseguibile Rust di circa 5 MB con il client incluso, dati in un file JSON. Il server Node resta disponibile come riserva, sugli stessi dati. |
| RNF-07 | Scalabilità | Pensato per una cerchia di amici. Riunioni fino a 12 persone, limitate da CPU e upload dell'host (circa 10-15 Mbps con 12 persone). |
| RNF-08 | Usabilità | Interfaccia in italiano, adattiva, installabile; scorciatoie Ctrl+K (ricerca) e Alt+H (mano). |
| RNF-09 | Raggiungibilità | Dietro NAT restrittivi serve un server TURN configurabile (`ICE_SERVERS`). |
| RNF-10 | Mobile | Le notifiche dipendono dai servizi push di Google, Apple e Mozilla; su iPhone arrivano solo con l'app installata (iOS 16.4+) e iOS sospende l'app appena va in background. |

## 8. Limiti noti

- **Forward secrecy assente**: la chiave di ogni amicizia è statica (passo successivo: Double Ratchet).
- **Più dispositivi**: ognuno ha la propria cronologia e non vede ciò che si scrive dagli altri; la coda offline viene cancellata appena il primo dispositivo conferma di averla ricevuta.
- **Gruppi**: il mittente è garantito da chiave del gruppo + server, non da una firma per ogni messaggio; finché il proprietario non torna online dopo un'uscita si usa la chiave precedente.
- **Cronologia locale non cifrata a riposo** con la password.
- **Metadati visibili al server**: chi è amico di chi, chi è in quale gruppo, quando si è online, quando e quanto pesano i messaggi in coda.
- **Riunioni**: l'host decifra e inoltra i flussi di tutti; con la scheda dell'host chiusa la riunione finisce.
- **Audio e video delle chiamate** sono cifrati dal browser (DTLS-SRTP): la parte post-quantistica lì dipende dal browser.
- Chiamate tra più dispositivi, gruppi e riunioni grandi sono provati nei test automatici; le prove tra dispositivi veri sul Raspberry sono ancora da fare.
