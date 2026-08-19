# M012: Sostituzione Docker con Qdrant nativo gestito

**Vision:** Eliminare la dipendenza da Docker eseguendo Qdrant come processo nativo gestito da GSD, con Web UI embedded e zero configurazione manuale.

## Success Criteria

- `npm install gsd-qdrant-knowledge` funziona senza Docker installato
- Qdrant si avvia automaticamente al primo avvio CLI/MCP con health check
- `localhost:6333/dashboard` mostra la Web UI funzionante su Windows, macOS, Linux
- Se Qdrant è già attivo su 6333, viene riutilizzato senza avviarne uno nuovo
- `npm uninstall gsd-qdrant-knowledge` pulisce binario e cache
- Codice esistente (CLI, MCP, hooks) funziona senza modifiche con Qdrant nativo

## Key Risks / Unknowns

- **Web UI su Windows non inclusa nel binario** — gli asset devono essere scaricati e serviti dal runtime — rischio alto perché è l'unico punto dove l'architettura si discosta dal comportamento standard di Qdrant
- **Shutdown pulito su Windows** — SIGTERM non sempre funziona, serve fallback kill — rischio medio perché impatta la pulizia del processo
- **Migration da Docker** — utenti con dati esistenti devono migrare lo storage — rischio medio perché richiede gestione della compatibilità

## Proof Strategy

- Web UI su Windows → retire in S02 dimostrando localhost:6333/dashboard funzionante
- Shutdown pulito su Windows → retire in S01 dimostrando terminazione corretta del child process
- Migration da Docker → retire in S05 dimostrando trasferimento storage Docker → nativo

## Verification Classes

- Contract verification: test unitari per process manager, health check, port detection
- Integration verification: Qdrant nativo + CLI sync + MCP auto_retrieve funzionano insieme
- Operational verification: avvio, health check, shutdown, riavvio, persistenza verificati in ciclo completo
- UAT / human verification: Web Dashboard accessibile e funzionante su tutte le piattaforme

## Milestone Definition of Done

- Tutte le slice completate con demo verificabili
- Componenti condivisi (process manager, HTTP server) effettivamente integrati
- Il CLI entry point esiste ed è esercitato con Qdrant nativo
- I success criteria sono ricontrollati contro comportamento live
- Gli scenari di acceptance integrati finali passano

## Requirement Coverage

- Covers: FRC sostituzione Docker, RFC Qdrant componente interno, gestione processo, health check, shutdown, gestione porte, persistenza, configurazione, logging, compatibilità
- Partially covers: migration da Docker (documentata ma non automatizzata)
- Leaves for later: Qdrant Cloud, cluster multi-node, aggiornamento automatico binario
- Orphan risks: nessuno

## Slices

- [ ] **S01: Process manager — binary launch, health check, shutdown** `risk:high` `depends:[]`
  > After this: Qdrant parte come child process, health check conferma pronto, shutdown pulito alla chiusura CLI

- [ ] **S02: Web UI embedded — asset download, embedding, serving su /dashboard** `risk:medium` `depends:[S01]`
  > After this: localhost:6333/dashboard mostra la Web UI funzionante su tutte le piattaforme

- [ ] **S03: Port conflict detection — rilevamento Qdrant esistente e riutilizzo** `risk:medium` `depends:[S01]`
  > After this: se Qdrant è già attivo su 6333, viene riutilizzato; se porta occupata da altro processo, errore chiaro

- [ ] **S04: Persistence + configuration + logging** `risk:low` `depends:[S01]`
  > After this: dati persistenti tra riavvii, configurazione customizzabile via env vars, log Qdrant separati

- [ ] **S05: Cleanup + migration + final integration** `risk:low` `depends:[S02, S03, S04]`
  > After this: npm uninstall pulisce la cache, migration da Docker documentata e verificata, integrazione completa CLI+MCP+Qdrant nativo

## Horizontal Checklist

- [x] Graceful shutdown / cleanup on termination — S01, S05
- [ ] Reconnection / retry strategy verified for Qdrant process lifecycle
- [ ] Every D### from prior milestones re-evaluated — still valid at new scope
- [ ] Shared resource budget confirmed — porta 6333/6334 non conflittuali

## Boundary Map

### S01 → S02

Produces:
- `src/qdrant-process-manager.js` — interfaccia: `start()`, `stop()`, `healthCheck()`, `isRunning()`
- Child process con stdout/stderr reindirizzati a log separati

Consumes:
- nothing (first slice)

### S01 → S03

Produces:
- `src/qdrant-process-manager.js` — stessa interfaccia, con metodo `detectExisting()`

Consumes:
- nothing (first slice)

### S01 → S04

Produces:
- `src/qdrant-process-manager.js` — con supporto config e logging separato

Consumes:
- nothing (first slice)

### S02 → S05

Produces:
- Web UI assets nella cache npm, server HTTP integrato per servire `/dashboard`

Consumes:
- `src/qdrant-process-manager.js` (S01) — per servire UI su porta Qdrant

### S03 → S05

Produces:
- Logica di rilevamento porta e riutilizzo Qdrant esistente

Consumes:
- `src/qdrant-process-manager.js` (S01)

### S04 → S05

Produces:
- Configurazione Qdrant persistente, log separati, struttura storage

Consumes:
- `src/qdrant-process-manager.js` (S01)
