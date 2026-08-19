# S01: Process manager — binary launch, health check, shutdown

**Goal:** Qdrant parte come child process gestito da GSD, health check conferma pronto, shutdown pulito alla chiusura della CLI/MCP.
**Demo:** `gsd-qdrant-knowledge sync` avvia Qdrant se non attivo, attende health check, esegue sync, ferma Qdrant alla chiusura.

## Must-Haves

- Modulo `src/qdrant-process-manager.js` con interfaccia: `start()`, `stop()`, `healthCheck()`, `isRunning()`
- Estrazione binario Qdrant platform-specific dalla cache npm al primo avvio
- Child process lanciato con stdout/stderr reindirizzati a log separati
- Health check su `GET /healthz` con timeout configurabile
- Shutdown pulito con SIGTERM, fallback kill dopo timeout
- Integrazione nella CLI (`gsd-qdrant-template.js`) e MCP server

## Threat Surface

- **Abuse**: N/A — nessun input utente diretto al processo Qdrant
- **Data exposure**: N/A — il binario Qdrant non contiene dati sensibili
- **Input trust**: N/A — configurazione via env vars o file bundled

## Requirement Impact

- **Requirements touched**: FRC gestione processo, health check, shutdown
- **Re-verify**: CLI sync, MCP auto_retrieve, git hooks post-commit
- **Decisions revisited**: D001-D004 (nessuna modifica, Qdrant API invariata)

## Proof Level

- This slice proves: operational
- Real runtime required: yes
- Human/UAT required: no

## Verification

- `node --test tests/qdrant-process-manager.test.js` — test unitari process manager
- `node src/gsd-qdrant-template.js sync` — avvio Qdrant + health check + sync verificati
- `! test -S /tmp/qdrant-manager-*.pid` — processo terminato dopo shutdown

## Observability / Diagnostics

- Runtime signals: log stdout/stderr Qdrant in `.gsd/qdrant/logs/`, PID file in `.gsd/qdrant/runtime/`
- Inspection surfaces: `cat .gsd/qdrant/runtime/qdrant.pid` verifica processo attivo
- Failure visibility: errore chiaro con contenuto log di avvio se health check fallisce
- Redaction constraints: nessuna secret nei log

## Integration Closure

- Upstream surfaces consumed: `src/gsd-qdrant-template.js` (inizializzazione), `src/gsd-qdrant-mcp/index.js` (MCP server)
- New wiring introduced: process manager integrato come primo step in init() di template e MCP
- What remains before the milestone is truly usable end-to-end: Web UI (S02), port detection (S03), persistence (S04)

## Tasks

- [ ] **T01: Creare struttura cache e modulo process manager** `est:45m`
  - Why: Serve il foundation su cui costruire tutto il resto — estrazione binario e interfaccia di gestione
  - Files: `src/qdrant-process-manager.js`, `package.json`
  - Do: Creare `src/qdrant-process-manager.js` con classe `QdrantProcessManager`. Implementare: (1) `detectPlatform()` — rileva win32/darwin/linux e restituisce nome binario; (2) `getCacheDir()` — restituisce `path.join(process.env.APPDATA || process.env.HOME, '.gsd', 'qdrant')`; (3) `extractBinary()` — estrae binario dalla cache npm (path relativo a `__dirname/../.cache/qdrant/`); (4) `ensureBinary()` — chiama extractBinary se il binario non esiste; (5) `start()` — lancia child process con `child_process.spawn`, reindirizza stdout/stderr a `.gsd/qdrant/logs/qdrant.log`, scrive PID file; (6) `stop()` — invia SIGTERM, aspetta chiusura, fallback kill dopo 5s; (7) `healthCheck(timeout=30000)` — GET http://localhost:6333/healthz, ritenta ogni 1s fino a successo o timeout; (8) `isRunning()` — verifica PID file e se processo esiste. Il binario Qdrant è bundled in `.cache/qdrant/` con nome `qdrant-{platform}-{arch}`.
  - Verify: `test -s src/qdrant-process-manager.js`
  - Done when: modulo esiste con tutte le 8 metodi, binario platform-specific è referenziato in package.json files array

- [ ] **T02: Integrazione nella CLI — avvio automatico Qdrant** `est:30m`
  - Why: La CLI deve avviare Qdrant prima di qualsiasi operazione che richiede il database
  - Files: `src/gsd-qdrant-template.js`
  - Do: In `GSDKnowledgeSync.init()`, prima di `ensureCollection()`, chiamare `this.qdrantManager = new QdrantProcessManager()` e `await this.qdrantManager.start()`. Aggiungere import di `QdrantProcessManager` da `./qdrant-process-manager`. La chiamata a `start()` è non-bloccante: se Qdrant è già attivo, ritorna subito. Se deve avviarlo, attende health check. In caso di fallimento health check, throw errore chiaro con messaggio "Qdrant non pronto dopo {timeout}ms — verificare che non ci siano conflitti di porta".
  - Verify: `! grep -q "QdrantProcessManager" src/gsd-qdrant-template.js` returns false (il modulo è importato)
  - Done when: init() avvia Qdrant prima di ensureCollection(), errore chiaro se health check fallisce

- [ ] **T03: Integrazione nel MCP server — avvio automatico Qdrant** `est:20m`
  - Why: Il MCP server deve avere Qdrant pronto prima di servire tool auto_retrieve
  - Files: `src/gsd-qdrant-mcp/index.js`
  - Do: Nella funzione `createMcpServer()`, prima di registrare i tool, istanziare `QdrantProcessManager` e chiamare `start()`. Stesso pattern della CLI: non-bloccante se Qdrant attivo, health check se deve avviare. Il manager è condiviso tra CLI e MCP se lanciati dallo stesso processo genitore.
  - Verify: `! grep -q "QdrantProcessManager" src/gsd-qdrant-mcp/index.js` returns false
  - Done when: MCP server avvia Qdrant prima di creare server tools

- [ ] **T04: Shutdown pulito — cleanup alla chiusura** `est:20m`
  - Why: L'utente si aspetta che Qdrant venga fermato quando chiude la CLI/MCP, senza lasciare processi zombie
  - Files: `src/gsd-qdrant-template.js`, `src/gsd-qdrant-mcp/index.js`
  - Do: Aggiungere handler `process.on('SIGINT', ...)` e `process.on('SIGTERM', ...)` in entrambi i file. Quando ricevuti, chiamare `this.qdrantManager.stop()` che invia SIGTERM al child process e aspetta max 5 secondi. Dopo 5s, se il processo è ancora vivo, chiama `kill('SIGKILL')`. Loggere "Qdrant stopped" o "Qdrant force-killed" a seconda del percorso.
  - Verify: `test -s src/gsd-qdrant-template.js`
  - Done when: SIGINT/SIGTERM triggerano shutdown Qdrant con fallback kill dopo 5s

- [ ] **T05: Test end-to-end avvio/shutdown** `est:30m`
  - Why: Verificare che il ciclo completo funzioni: avvio → health check → uso → shutdown
  - Files: `tests/qdrant-process-manager.test.js`
  - Do: Creare `tests/qdrant-process-manager.test.js` con test Node.js (node --test). Testare: (1) `detectPlatform()` restituisce nome binario corretto per la piattaforma corrente; (2) `healthCheck()` ritorna true quando Qdrant è raggiungibile (usare un mock HTTP server); (3) `healthCheck()` throw errore dopo timeout quando nessun servizio risponde; (4) `start()` lancia child process e scrive PID file; (5) `stop()` termina il processo. Usare un HTTP mock server per simulare Qdrant health endpoint (non serve un vero Qdrant per i test unitari).
  - Verify: `node --test tests/qdrant-process-manager.test.js`
  - Done when: tutti i test passano, ciclo completo avvio→health→shutdown verificato

## Files Likely Touched

- `src/qdrant-process-manager.js` (new)
- `src/gsd-qdrant-template.js` (modified)
- `src/gsd-qdrant-mcp/index.js` (modified)
- `package.json` (modified — files array)
- `tests/qdrant-process-manager.test.js` (new)
