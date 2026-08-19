# S02: Web UI embedded — asset download, embedding, serving su /dashboard

**Goal:** Gli asset della Web UI di Qdrant sono inclusi nel package e serviti dal runtime su `/dashboard`. L'utente accede a `localhost:6333/dashboard` come con Docker.
**Demo:** `localhost:6333/dashboard` mostra la Web UI di Qdrant con console REST, collection browser e tutorial.

## Must-Haves

- Download asset Web UI da GitHub releases di Qdrant (una volta, durante setup o primo avvio)
- Asset inclusi nel package npm (`files` array di package.json)
- HTTP server interno che serve gli asset statici su `/dashboard`
- Compatibilità con percorso `/dashboard` (non root, non `/qdrant/dashboard`)
- Funzionante su Windows, macOS, Linux

## Threat Surface

- **Abuse**: N/A — la Web UI è accessibile solo in localhost
- **Data exposure**: La Web UI mostra dati della collection Qdrant (vettori, payload) — accessibile solo da localhost
- **Input trust**: Console REST della Web UI permette chiamate arbitrarie a Qdrant API — ma solo da localhost

## Requirement Impact

- **Requirements touched**: FRC Dashboard, RFC nessuna modifica alle API
- **Re-verify**: Web UI accessibile su tutte le piattaforme
- **Decisions revisited**: Nessuna decisione preesistente modificata

## Proof Level

- This slice proves: integration
- Real runtime required: yes
- Human/UAT required: yes (verifica visuale Web UI)

## Verification

- `curl -s http://localhost:6333/dashboard | grep -q "Qdrant"` — pagina dashboard restituita
- `test -s .cache/qdrant-web-ui/index.html` — asset Web UI presenti nella cache
- `! grep -q "TODO" src/qdrant-web-server.js` — nessuna implementazione stub

## Observability / Diagnostics

- Runtime signals: log HTTP server (porte, percorsi serviti)
- Inspection surfaces: `curl http://localhost:6333/dashboard` verifica risposta HTTP
- Failure visibility: errore chiaro se asset Web UI non trovati nella cache
- Redaction constraints: nessuna secret

## Integration Closure

- Upstream surfaces consumed: `src/qdrant-process-manager.js` (S01) — per integrarsi sulla stessa porta
- New wiring introduced: HTTP server separato che serve static files su `/dashboard`
- What remains before the milestone is truly usable end-to-end: port detection (S03), persistence (S04), cleanup (S05)

## Tasks

- [ ] **T01: Script download asset Web UI** `est:30m`
  - Why: Gli asset della Web UI non sono inclusi nel binario Qdrant (scelta dei developer). Devono essere scaricati e inclusi nel package.
  - Files: `src/download-web-ui.js`, `package.json`
  - Do: Creare `src/download-web-ui.js` che: (1) scarica gli asset Web UI dall'ultimo release di Qdrant su GitHub (URL: `https://github.com/qdrant/qdrant/releases/latest/download/web-ui.tar.gz` o equivalente); (2) estrae gli asset in `.cache/qdrant-web-ui/`; (3) verifica integrità (controlla che `index.html` esista). Lo script è eseguibile via `node src/download-web-ui.js` e viene chiamato durante `npm install` (postinstall) o al primo avvio se gli asset non sono presenti. Aggiungere `src/download-web-ui.js` al `files` array di package.json.
  - Verify: `test -s src/download-web-ui.js`
  - Done when: script scarica ed estrae asset Web UI, file incluso in package.json

- [ ] **T02: HTTP server per servire Web UI** `est:30m`
  - Why: Serve gli asset statici della Web UI sul percorso `/dashboard` della porta 6333
  - Files: `src/qdrant-web-server.js`
  - Do: Creare `src/qdrant-web-server.js` con funzione `startWebUiServer(port=6333)`. Usa `http` module nativo Node.js (nessuna dipendenza esterna). Mappa `/dashboard` e `/dashboard/*` alla directory `.cache/qdrant-web-ui/`. Mappa anche `/` (root) a `/dashboard` per redirect automatico. Imposta CORS headers limitati a `localhost`. Restituisce oggetto con `stop()` per fermare il server. Gestisce errori 404 per percorsi non trovati. Logga "Web UI served at http://localhost:6333/dashboard".
  - Verify: `test -s src/qdrant-web-server.js`
  - Done when: server HTTP serve asset statici su /dashboard, 404 per altri percorsi

- [ ] **T03: Integrazione nel process manager** `est:20m`
  - Why: Il web server deve partire insieme a Qdrant e fermarsi con esso
  - Files: `src/qdrant-process-manager.js`, `src/qdrant-web-server.js`
  - Do: In `QdrantProcessManager.start()`, dopo aver lanciato Qdrant e completato health check, chiamare `startWebUiServer()` sulla stessa porta (6333). Attenzione: Qdrant serve già `/dashboard` nativamente, ma su Windows il binario non include gli asset. Quindi: se Qdrant serve `/dashboard` nativamente (Linux/macOS), non avviare web server separato. Se Qdrant non serve `/dashboard` (Windows), avviare `qdrant-web-server.js`. La logica di detection: fare `GET http://localhost:6333/dashboard` dopo health check. Se 200 con contenuto HTML → Qdrant serve UI nativamente. Se 404 o errore → avviare web server separato.
  - Verify: `! grep -q "TODO" src/qdrant-process-manager.js`
  - Done when: web server parte solo se Qdrant non serve UI nativamente, detection automatica piattaforma

- [ ] **T04: Test Web UI su tutte le piattaforme** `est:30m`
  - Why: Verificare che la Web UI sia accessibile e funzionante su tutte le piattaforme target
  - Files: `tests/qdrant-web-ui.test.js`
  - Do: Creare `tests/qdrant-web-ui.test.js` con test Node.js. Testare: (1) `startWebUiServer()` avvia HTTP server sulla porta specificata; (2) `GET /dashboard` restituisce 200 con HTML; (3) `GET /dashboard/api/...` serve file dalla directory corretta; (4) `GET /` redirect a `/dashboard`; (5) `stop()` ferma il server. Usare HTTP mock server per testare senza Qdrant reale.
  - Verify: `node --test tests/qdrant-web-ui.test.js`
  - Done when: tutti i test passano, Web UI verificata su percorsi corretti

## Files Likely Touched

- `src/download-web-ui.js` (new)
- `src/qdrant-web-server.js` (new)
- `src/qdrant-process-manager.js` (modified)
- `package.json` (modified — files array, postinstall)
- `tests/qdrant-web-ui.test.js` (new)
