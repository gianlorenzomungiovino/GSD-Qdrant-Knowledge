# S04: Persistence + configuration + logging

**Goal:** Dati Qdrant persistenti tra riavvii, configurazione customizzabile via env vars, log Qdrant separati dal logging GSD.
**Demo:** I dati indicizzati sopravvivono tra riavvii della CLI, la configurazione è leggibile e modificabile, i log Qdrant sono in file separato.

## Must-Haves

- Directory storage persistente: `.gsd/qdrant/storage/` con `storage/`, `snapshots/`, `wal/`
- File di configurazione Qdrant (`production.yaml`) estratto dalla cache npm
- Override configurazione via variabili ambiente `QDRANT_*`
- Log Qdrant separati: `.gsd/qdrant/logs/qdrant.log`
- Struttura directory indipendente da Docker (niente mount volume)

## Threat Surface

- **Abuse**: N/A — la configurazione è locale, nessun accesso remoto
- **Data exposure**: I dati di storage contengono embedding vettoriali di progetti GSD — accessibili solo localmente
- **Input trust**: Variabili ambiente possono sovrascrivere configurazione — ma solo da chi ha accesso al sistema

## Requirement Impact

- **Requirements touched**: FRC persistenza, configurazione, logging separato
- **Re-verify**: Persistenza dati tra riavvii, configurazione customizzata
- **Decisions revisited**: Nessuna decisione preesistente modificata

## Proof Level

- This slice proves: operational
- Real runtime required: yes
- Human/UAT required: no

## Verification

- `test -d .gsd/qdrant/storage` — directory storage esiste dopo avvio
- `test -s .gsd/qdrant/logs/qdrant.log` — log Qdrant scritti
- `node --test tests/qdrant-persistence.test.js` — test persistenza tra riavvii

## Observability / Diagnostics

- Runtime signals: log Qdrant in file separato, struttura storage verificabile
- Inspection surfaces: `ls -la .gsd/qdrant/storage/` verifica struttura storage
- Failure visibility: errore chiaro se directory storage non scrivibile
- Redaction constraints: nessuna secret nei log

## Integration Closure

- Upstream surfaces consumed: `src/qdrant-process-manager.js` (S01) — per passare config e log path al processo Qdrant
- New wiring introduced: configurazione Qdrant da file bundled + env vars, struttura directory persistente
- What remains before the milestone is truly usable end-to-end: cleanup (S05)

## Tasks

- [ ] **T01: Struttura directory e configurazione** `est:30m`
  - Why: Qdrant richiede una struttura directory specifica per lo storage e un file di configurazione
  - Files: `src/qdrant-process-manager.js`, `src/qdrant-config.js` (new)
  - Do: Creare `src/qdrant-config.js` con: (1) `getStorageDir()` — restituisce `path.join(getCacheDir(), 'storage')`; (2) `getConfigPath()` — restituisce `path.join(getCacheDir(), 'config.yaml')`; (3) `ensureStorageDir()` — crea directory storage se non esiste (storage/, snapshots/, wal/); (4) `extractConfig()` — estrae file di configurazione bundled in `.cache/qdrant-config/production.yaml` nella cache; (5) `resolveConfig()` — merge configurazione di default (da file) con override da env vars (`QDRANT_HTTP_PORT`, `QDRANT_STORAGE_PATH`, ecc.). Il file di configurazione bundled ha valori di default funzionanti. In `QdrantProcessManager.start()`, chiamare `ensureStorageDir()` e `resolveConfig()` prima di lanciare Qdrant, passando il path del config file come argomento `--config`.
  - Verify: `test -s src/qdrant-config.js`
  - Done when: struttura directory creata automaticamente, configurazione da file + env vars funzionante

- [ ] **T02: Logging separato per Qdrant** `est:20m`
  - Why: I log di Qdrant devono essere separati dal logging GSD per diagnostica indipendente
  - Files: `src/qdrant-process-manager.js`
  - Do: Modificare `QdrantProcessManager.start()` per reindirizzare stdout e stderr del child process Qdrant a file separati: `.gsd/qdrant/logs/qdrant.log`. Usare `fs.createWriteStream()` con append mode. Non reindirizzare a `/dev/null` o ignorare — i log sono utili per diagnostica. Il logging GSD (console.log/warn/error) rimane invariato e separato.
  - Verify: `test -s src/qdrant-process-manager.js`
  - Done when: log Qdrant scritti in file separato, logging GSD invariato

- [ ] **T03: Test persistenza e configurazione** `est:30m`
  - Why: Verificare che i dati persistano tra riavvii e che la configurazione sia correttamente applicata
  - Files: `tests/qdrant-persistence.test.js`
  - Do: Creare `tests/qdrant-persistence.test.js` con test Node.js. Testare: (1) `ensureStorageDir()` crea tutte le sottodirectory necessarie; (2) `resolveConfig()` merge correttamente default + env vars; (3) `extractConfig()` estrae file di configurazione; (4) il child process Qdrant riceve il path corretto del config file. Per testare la persistenza reale, usare un mock Qdrant (o un container Docker Qdrant isolato) e verificare che i dati sopravvivano tra avvi. Testare override env vars: `QDRANT_HTTP_PORT=6334` cambia la porta.
  - Verify: `node --test tests/qdrant-persistence.test.js`
  - Done when: tutti i test passano, persistenza e configurazione verificate

## Files Likely Touched

- `src/qdrant-config.js` (new)
- `src/qdrant-process-manager.js` (modified)
- `package.json` (modified — files array, config bundled)
- `tests/qdrant-persistence.test.js` (new)
