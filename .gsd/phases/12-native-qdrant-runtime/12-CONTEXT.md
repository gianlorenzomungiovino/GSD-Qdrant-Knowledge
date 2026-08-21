---
id: M012
title: "Sostituzione Docker con Qdrant nativo gestito"
status: ready
created_at: 2026-07-24
---

# M012: Sostituzione Docker con Qdrant nativo gestito

**Gathered:** 2026-07-24
**Status:** Ready for planning

## Project Description

Rimuovere la dipendenza da Docker Desktop, WSL2 e Hyper-V eseguendo Qdrant come processo nativo gestito direttamente da GSD. Il binario Qdrant viene bundled nel package npm e gli asset della Web UI sono incorporati nell'applicazione.

## Why This Milestone

Attualmente GSD utilizza Docker esclusivamente per ospitare Qdrant. Questo introduce:
- Dipendenza da Docker Desktop, WSL2, Hyper-V
- Maggiore consumo RAM
- Installazione più complessa
- Impatto misurabile sulle prestazioni dell'inferenza locale (llama.cpp)

Il binario nativo di Qdrant è maturo e disponibile per tutte le piattaforme principali. Eliminare Docker rende il tool più leggero, accessibile e zero-config.

## User-Visible Outcome

### When this milestone is complete, the user can:

- Installare e usare GSD-Qdrant senza Docker, WSL2 o Hyper-V
- Avviare GSD e avere Qdrant pronto automaticamente (health check incluso)
- Accedere alla Web Dashboard su `http://localhost:6333/dashboard` come prima
- Disinstallare GSD con `npm uninstall` e vedere la cache Qdrant pulita automaticamente
- Continuare a usare tutte le API REST di Qdrant senza alcuna modifica

### Entry point / environment

- Entry point: CLI `gsd-qdrant-knowledge` + MCP server `gsd-qdrant-mcp`
- Environment: local dev (Windows, macOS, Linux)
- Live dependencies involved: Qdrant (embedded runtime), porta 6333/6334

## Completion Class

- Contract complete means: npm install → primo avvio → Qdrant pronto → auto_retrieve funzionante, tutto verificabile via test e comandi
- Integration complete means: Qdrant nativo + Web UI + API REST funzionano insieme, compatibili con codice esistente che punta a `localhost:6333`
- Operational complete means: avvio, health check, shutdown pulito, rilevamento porte occupate, persistenza dati, migration da Docker — tutto verificato su Windows, macOS, Linux

## Final Integrated Acceptance

- L'utente installa GSD su una macchina senza Docker, esegue un comando CLI e ottiene risultati da Qdrant funzionante — senza mai interagire con Qdrant direttamente
- La Web Dashboard è accessibile su `localhost:6333/dashboard` con le stesse funzionalità della versione Docker
- `npm uninstall gsd-qdrant-knowledge` rimuove completamente il binario Qdrant e la cache, senza lasciare residui

## Architectural Decisions

### Qdrant come child process gestito

**Decision:** Qdrant viene lanciato come child process della CLI/MCP server. Alla chiusura della CLI (SIGINT/SIGTERM), Qdrant viene terminato in modo pulito.

**Rationale:** Semplice, no daemon separato, ciclo di vita legato alla sessione di lavoro. L'utente non deve gestire processi esterni.

**Alternatives Considered:**
- Background daemon separato — più robusto ma più complesso, richiede gestione dello stato globale
- Processo standalone lanciato dall'utente — contraddice l'obiettivo zero-config

### Web UI embedded negli asset dell'applicazione

**Decision:** Gli asset della Web UI di Qdrant (scaricati da GitHub releases) vengono inclusi nel package npm e serviti dal runtime gestito su `/dashboard`.

**Rationale:** Su Windows il binario Qdrant non include la Web UI (scelta esplicita dei developer). Embedding mantiene l'esperienza identica a Docker.

**Alternatives Considered:**
- Nessuna UI — più semplice ma perde la Dashboard Web
- UI opzionale con download separato — più complesso per l'utente, esperienza frammentata

### Binario Qdrant bundled nel package npm

**Decision:** Il binario Qdrant viene bundled nel package npm (platform-specific: win32-x64, darwin-x64, linux-x64) ed estratto nella cache npm al primo avvio.

**Rationale:** Installazione zero-dipendenze, l'utente non deve scaricare nulla manualmente.

**Alternatives Considered:**
- Download al primo avvio — richiede connessione internet, più lento
- Download durante setup — controllo sul momento del download ma più step per l'utente

### Rilevamento e riutilizzo di Qdrant esistente

**Decision:** All'avvio, GSD verifica se un Qdrant è già attivo sulla porta 6333 (health check). Se sì, lo riutilizza senza avviarne uno nuovo.

**Rationale:** Retrocompatibilità con installazioni Docker esistenti, evita duplicazione di processi.

**Alternatives Considered:**
- Errore esplicito se porta occupata — più sicuro ma meno flessibile
- Porta alternativa automatica — più flessibile ma cambia l'URL, rompe compatibilità

### Configurazione nella cache del package

**Decision:** Il file di configurazione di Qdrant (`production.yaml`) viene bundled nel package e estratto nella stessa cache del binario. Sovrascrivibile con variabili ambiente `QDRANT_*`.

**Rationale:** Configurazione di default funzionante out-of-the-box, personalizzabile via env vars senza modificare file.

**Alternatives Considered:**
- Configurazione in `~/.gsd/qdrant/` — persiste tra reinstallazioni ma più complesso da gestire

## Error Handling Strategy

- **Avvio Qdrant fallito:** errore chiaro con log di avvio, nessun proseguimento con inizializzazione parziale
- **Porta occupata da processo non-Qdrant:** errore esplicito con messaggio "Qdrant già in esecuzione su 6333 — fermare l'istanza esistente o usare QDRANT_PORT diversa"
- **Shutdown non riuscito:** dopo timeout, kill brutale come fallback (mai come comportamento normale)
- **Health check timeout:** configurabile, errore chiaro se Qdrant non è pronto entro il timeout
- **Persistenza danneggiata:** errore chiaro, suggerimento di ripristino da snapshot

## Risks and Unknowns

- **Windows code signing** — il binario Qdrant non è firmato su Windows, potrebbe causare avvisi UAC o blocco da antivirus
- **Shutdown su Windows** — SIGTERM non sempre funziona su Windows, serve gestione specifica del processo
- **Migration da Docker** — utenti con dati esistenti su Docker devono migrare la cartella di storage
- **Dimensione package** — tre binari Qdrant + Web UI ≈ 50-80MB, potrebbe essere un problema per bandwidth limitata
- **Aggiornamenti Qdrant** — nuove versioni di Qdrant richiedono aggiornamento del package npm
- **Conflitti di porta** — se un altro servizio usa la 6333, GSD deve fallire con errore chiaro
- **Web UI asset** — gli asset della Web UI devono essere scaricati e mantenuti aggiornati da GitHub releases

## Existing Codebase / Prior Art

- `src/gsd-qdrant-template.js` — classe GSDKnowledgeSync, connessione a Qdrant via `QDRANT_URL` (default `http://localhost:6333`)
- `src/gsd-qdrant-mcp/index.js` — MCP server, stessa configurazione Qdrant
- `src/cli.js` — CLI entry point, health check esistente prima di sync
- `src/hooks/post-commit.sh/.bat/.ps1` — hook git per auto-sync con health check
- `SETUP.md` — documentazione attuale con istruzioni Docker e standalone
- `README.md` — feature documentation, architettura attuale

## Relevant Requirements

- FRC: Sostituzione Docker con Qdrant gestito nativamente
- RFC: Qdrant come componente interno, nessuna modifica alle API, Dashboard mantenuta
- Processo gestito: avvio automatico, health check, shutdown pulito
- Gestione porte: verifica disponibilità, rilevamento Qdrant esistente
- Persistenza: storage indipendente da Docker
- Configurazione: trasferimento parametri Docker in config Qdrant
- Logging: separato dal logging GSD
- Compatibilità: codice esistente invariato

## Scope

### In Scope

- Bundling binario Qdrant (win32, darwin, linux) nel package npm
- Download e gestione asset Web UI di Qdrant
- Estrazione binario e config nella cache npm al primo avvio
- Gestione ciclo di vita Qdrant (avvio, health check, shutdown) come child process
- Server HTTP interno per servire Web UI su `/dashboard`
- Rilevamento e riutilizzo di Qdrant esistente su porta 6333
- Health check configurabile con timeout
- Cleanup cache durante `npm uninstall`
- Log separati per Qdrant
- Migration guide da Docker a nativo
- Test su Windows, macOS, Linux

### Out of Scope / Non-Goals

- Modificare la logica del RAG
- Modificare il database vettoriale
- Cambiare API di Qdrant
- Cambiare schema delle collection
- Introdurre nuove funzionalità di retrieval
- Supporto Qdrant Cloud
- Cluster Qdrant multi-node

## Technical Constraints

- Il binario Qdrant deve funzionare su Windows, macOS (x64), Linux (x64)
- La Web UI deve essere servita su `localhost:6333/dashboard` senza configurazione
- L'endpoint REST Qdrant deve rimanere identico (`localhost:6333`)
- Il codice esistente che punta a `localhost:6333` non deve essere modificato
- La persistenza deve sopravvivere tra riavvii e reinstallazioni
- `npm uninstall` deve pulire la cache Qdrant

## Integration Points

- `@qdrant/js-client-rest` — client Node.js per Qdrant API (già usato, invariato)
- `@xenova/transformers` — embedding model (invariato)
- `@modelcontextprotocol/sdk` — MCP server (invariato nella logica, cambia solo come Qdrant è raggiunto)
- Git hooks (`post-commit`) — health check esistente, compatibile con Qdrant nativo
- `.mcp.json` — configurazione MCP (invariata, `QDRANT_URL` rimane `localhost:6333`)

## Testing Requirements

- **Test avvio automatico:** Qdrant viene avviato al primo avvio senza intervento utente
- **Test shutdown:** Qdrant viene terminato pulitamente alla chiusura della CLI
- **Test health check:** GSD attende health check prima di procedere
- **Test dashboard:** `localhost:6333/dashboard` è raggiungibile e funzionale
- **Test persistenza:** dati Qdrant sopravvivono tra riavvii e reinstallazioni del package
- **Test riavvio processo:** riavviare la CLI riutilizza il processo Qdrant esistente
- **Test migration:** migrare da installazione Docker a nativo senza perdere dati
- **Test compatibilità:** codice esistente (CLI, MCP, hooks) funziona con Qdrant nativo
- **Test cross-platform:** tutto funziona su Windows, macOS, Linux
- **Test uninstall:** `npm uninstall` pulisce binario e cache

## Acceptance Criteria

- [ ] `npm install gsd-qdrant-knowledge` funziona senza Docker installato
- [ ] Primo avvio CLI estrae binario Qdrant e avvia processo automaticamente
- [ ] Health check verifica Qdrant pronto prima di sync/retrieval
- [ ] `localhost:6333/dashboard` accessibile con Web UI funzionante su tutte le piattaforme
- [ ] `localhost:6333` API REST funzionante (stesso comportamento di prima)
- [ ] Se Qdrant è già attivo su 6333 → riutilizzato, nessun nuovo processo avviato
- [ ] Chiusura CLI termina Qdrant in modo pulito (con fallback kill dopo timeout)
- [ ] Dati Qdrant persistenti tra riavvii (storage in directory indipendente)
- [ ] `npm uninstall gsd-qdrant-knowledge` rimuove binario e cache Qdrant
- [ ] Codice CLI/MCP/hook esistente funziona senza modifiche con Qdrant nativo
- [ ] Test passano su Windows, macOS, Linux
- [ ] Migration guide documentata per utenti Docker esistenti

## Open Questions

- Qual è la versione minima di Qdrant necessaria per supportare TurboQuant (attualmente usato nel progetto)?
- Gli asset della Web UI hanno un URL di download stabile su GitHub releases?
- Come gestire il caso in cui l'utente ha un Qdrant Docker in esecuzione ma vuole migrare al nativo?
- Serve un comando `gsd-qdrant-knowledge qdrant-status` per verificare lo stato del processo Qdrant?
- Come gestire gli aggiornamenti del binario Qdrant quando l'utente ha una versione vecchia bundled?
