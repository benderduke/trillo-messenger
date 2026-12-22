# Documentazione di Trillo Messenger

| Documento | Contenuto |
|---|---|
| [Analisi funzionale](analisi-funzionale.md) | Visione, attori, glossario, casi d'uso, requisiti funzionali e non funzionali, stati di messaggi, file e chiamate, limiti. |
| [Analisi tecnica](analisi-tecnica.md) | Architettura, server (API, protocolli WebSocket, modello dati), client, crittografia, sequenze (registrazione, amicizia via link, consegna, WebRTC, chiamate, file, riunioni, push), deploy su Raspberry con nginx, test, modello di minaccia. |

## Diagrammi

I diagrammi sono blocchi ` ```plantuml ` dentro i file Markdown. GitHub non li disegna da solo; per vederli:

- **VS Code**: estensione *PlantUML* (jebbs.plantuml), poi anteprima del Markdown o `Alt+D` dentro un blocco;
- **IntelliJ / WebStorm**: plugin *PlantUML Integration*;
- **riga di comando**: `java -jar plantuml.jar docs/*.md` genera un'immagine per ogni blocco;
- **online**: incollare il blocco su <https://www.plantuml.com/plantuml>.

I diagrammi non di sequenza usano `!pragma layout smetana`, così si disegnano anche senza Graphviz installato.

## Stato

Documenta la versione 0.2.0 su `main` (commit `8d86588`). Le parti segnate 🟡 (note legali, notifiche push, configurazione del Raspberry) non sono ancora su `main` e vanno riallineate quando ci arriveranno.
