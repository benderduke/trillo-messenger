# Documentazione di Trillo Messenger

| Documento | Contenuto |
|---|---|
| [Analisi funzionale](analisi-funzionale.md) | Visione, attori, glossario, casi d'uso, 61 requisiti funzionali (account e più dispositivi, amicizie, chat, file, gruppi, ricerca, chiamate, riunioni, app e notifiche), requisiti non funzionali, limiti. |
| [Analisi tecnica](analisi-tecnica.md) | Architettura, server Rust e Node (API, protocolli WebSocket, modello dati, push), client (collegamenti per dispositivo, background), crittografia ibrida P-256 + ML-KEM-768, gruppi, sequenze (registrazione, amicizia via link, scambio post-quantistico, gruppi, consegna, chiamate, file, riunioni, push), deploy e aggiornamento sul Raspberry, test, modello di minaccia. |

## Diagrammi

I diagrammi sono blocchi ` ```plantuml ` dentro i file Markdown. GitHub non li disegna da solo; per vederli:

- **VS Code**: estensione *PlantUML* (jebbs.plantuml), poi anteprima del Markdown o `Alt+D` dentro un blocco;
- **IntelliJ / WebStorm**: plugin *PlantUML Integration*;
- **riga di comando**: `java -jar plantuml.jar docs/*.md` genera un'immagine per ogni blocco;
- **online**: incollare il blocco su <https://www.plantuml.com/plantuml>.

I diagrammi non di sequenza usano `!pragma layout smetana`, così si disegnano anche senza Graphviz installato.

## Stato

Documenta `main` al commit `43eaab0` (22 dicembre 2026), con le PR 1-6 unite. Unica parte segnata ⏳: le notifiche push per i messaggi di gruppo, in lavorazione.
