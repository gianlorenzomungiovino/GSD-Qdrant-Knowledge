# S03: Port conflict detection — rilevamento Qdrant esistente e riutilizzo

**Goal:** Se Qdrant è già attivo sulla porta 6333, viene riutilizzato senza avviarne uno nuovo. Se la porta è occupata da un altro processo, errore chiaro.
**Demo:** Con Docker Qdrant in esecuzione su 6333, `gsd-qdrant-knowledge sync` lo riutilizza senza errori.

## Must-Haves

- Rilevamento processo Qdrant esistente sulla porta 6333
- Health check per verificare che il processo sulla porta sia effettivamente Qdrant
- Riutilizzo del processo esistente se è Qdrant
- Errore chiaro se la porta è occupata da processo non-Qdrant
- Compatibilità con installazioni Docker esistenti

## Threat Surface

- **Abuse**: N/A — rilevamento porta è locale a localhost
- **Data exposure**: N/A — nessun dato sensibile coinvolto
- **Input trust**: N/A — la porta è configurata, non input utente arbitrario

## Requirement Impact

- **Requirements touched**: FRC gestione porte, RFC compatibilità con Docker esistente
- **Re-verify**: CLI sync, MCP auto_retrieve con Qdrant Docker attivo
- **Decisions revisited**: Nessuna decisione preesistente modificata

## Proof Level

- This slice proves: integration
- Real runtime required: yes
- Human/UAT required: no

## Verification

- `node --test tests/qdrant-port-detection.test.js` — test unitari rilevamento porta
- `docker run -d --name qdrant-test -p 6333:6333 qdrant/qdrant` + `gsd-qdrant-knowledge sync` — riutilizzo Qdrant Docker verificato
- `! grep -q "TODO" src/qdrant-port-detection.js` — nessuna implementazione stub

## Observability / Diagnostics

- Runtime signals: log "Qdrant already running on 6333 — reusing" o "Port 6333 occupied by non-Qdrant process"
- Inspection surfaces: `lsof -i :6333` (Linux/macOS) o `netstat -ano | findstr 6333` (Windows) verifica processo sulla porta
- Failure visibility: messaggio errore chiaro con PID del processo occupante
- Redaction constraints: nessuna secret

## Integration Closure

- Upstream surfaces consumed: `src/qdrant-process-manager.js` (S01) — per integrare rilevamento nel flusso start()
- New wiring introduced: modulo `src/qdrant-port-detection.js` con funzione `detectExistingQdrant(port)`
- What remains before the milestone is truly usable end-to-end: persistence (S04), cleanup (S05)

## Tasks

- [ ] **T01: Modulo rilevamento porta** `est:30m`
  - Why: Serve capire se un processo Qdrant è già attivo sulla porta prima di decidere se avviarne uno nuovo
  - Files: `src/qdrant-port-detection.js`
  - Do: Creare `src/qdrant-port-detection.js` con: (1) `detectExistingQdrant(port=6333)` — prima fa health check su `GET http://localhost:{port}/healthz`; se 200, il processo è Qdrant e restituisce `{running: true, pid: null}`; (2) `getProcessOnPort(port)` — usa `netstat` (Windows) o `lsof` (Linux/macOS) per trovare PID sulla porta; (3) `isQdrantProcess(pid)` — verifica che il processo sia qdrant.exe/qdrant (legge nome processo o command line); (4) `resolvePortConflict(port)` — funzione principale: se health check passa → `{action: 'reuse', pid}`; se porta occupata da non-Qdrant → `{action: 'error', message: 'Porta occupata da processo non-Qdrant (PID: X)'}`; se porta libera → `{action: 'start'}`.
  - Verify: `test -s src/qdrant-port-detection.js`
  - Done when: modulo con 4 funzioni, rilevamento Qdrant esistente funzionante via health check

- [ ] **T02: Integrazione nel process manager** `est:20m`
  - Why: Il process manager deve usare il rilevamento porta prima di decidere se avviare Qdrant
  - Files: `src/qdrant-process-manager.js`
  - Do: In `QdrantProcessManager.start()`, prima di lanciare il child process, chiamare `detectExistingQdrant()`. Se `{action: 'reuse'}`, impostare `this.isExternal = true` e saltare l'avvio (Qdrant esterno è già pronto). Se `{action: 'start'}`, procedere con avvio normale. Se `{action: 'error'}`, throw errore chiaro: "Porta 6333 occupata da processo non-Qdrant (PID: X). Fermare il processo o usare QDRANT_URL diversa." Il flag `this.isExternal` indica che Qdrant è esterno e non deve essere fermato allo shutdown.
  - Verify: `! grep -q "TODO" src/qdrant-process-manager.js`
  - Done when: start() rileva Qdrant esistente e lo riutilizza, errore chiaro se porta occupata da altro

- [ ] **T03: Test rilevamento e riutilizzo** `est:30m`
  - Why: Verificare che il rilevamento funzioni correttamente in tutti i casi
  - Files: `tests/qdrant-port-detection.test.js`
  - Do: Creare `tests/qdrant-port-detection.test.js` con test Node.js. Testare: (1) `detectExistingQdrant()` ritorna `{action: 'reuse'}` quando health check passa (mock HTTP server); (2) `detectExistingQdrant()` ritorna `{action: 'start'}` quando porta è libera; (3) `detectExistingQdrant()` ritorna `{action: 'error'}` quando porta è occupata da processo non-Qdrant; (4) `resolvePortConflict()` gestisce tutti e tre i casi correttamente. Usare mock HTTP server per simulare health endpoint e mock per netstat/lsof.
  - Verify: `node --test tests/qdrant-port-detection.test.js`
  - Done when: tutti i test passano, tutti e tre i casi di rilevamento verificati

## Files Likely Touched

- `src/qdrant-port-detection.js` (new)
- `src/qdrant-process-manager.js` (modified)
- `tests/qdrant-port-detection.test.js` (new)
