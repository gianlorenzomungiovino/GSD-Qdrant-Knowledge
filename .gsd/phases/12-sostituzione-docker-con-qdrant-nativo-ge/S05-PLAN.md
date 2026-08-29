# S05: Cleanup + migration + final integration

**Goal:** `npm uninstall` pulisce binario e cache Qdrant, migration da Docker documentata e verificata, integrazione completa CLI+MCP+Qdrant nativo funzionante.
**Demo:** `npm uninstall gsd-qdrant-knowledge` rimuove tutto, migration guide permette a utenti Docker di migrare senza perdere dati.

## Must-Haves

- Cleanup cache Qdrant durante `npm uninstall` (postuninstall script)
- Migration guide: trasferimento storage da Docker a nativo
- Test integrazione end-to-end: CLI sync + MCP auto_retrieve con Qdrant nativo
- Test cross-platform: tutto funziona su Windows, macOS, Linux
- Documentazione aggiornata: README.md e SETUP.md

## Threat Surface

- **Abuse**: N/A — cleanup è locale, migration richiede intervento utente consapevole
- **Data exposure**: La migration copia dati di storage — verificare che non vengano esposti
- **Input trust**: N/A — migration è guidata, nessun input utente arbitrario

## Requirement Impact

- **Requirements touched**: FRC cleanup, migration, RFC compatibilità
- **Re-verify**: npm install/uninstall, CLI sync, MCP auto_retrieve, documentazione
- **Decisions revisited**: Nessuna decisione preesistente modificata

## Proof Level

- This slice proves: final-assembly
- Real runtime required: yes
- Human/UAT required: yes (verifica visuale Web UI, migration manuale)

## Verification

- `npm uninstall gsd-qdrant-knowledge && test -d .gsd/qdrant` — directory cleanup verificata
- `node --test tests/qdrant-integration.test.js` — test integrazione completa
- `grep -q "native" README.md` — documentazione aggiornata
- Migration verificata: dati Docker → nativo senza perdita

## Observability / Diagnostics

- Runtime signals: log cleanup e migration in `.gsd/qdrant/logs/`
- Inspection surfaces: `ls -la .gsd/qdrant/` verifica stato cache dopo uninstall
- Failure visibility: errore chiaro se cleanup fallisce (processo Qdrant ancora attivo)
- Redaction constraints: nessuna secret

## Integration Closure

- Upstream surfaces consumed: tutte le slice precedenti (S01-S04)
- New wiring introduced: postuninstall script, migration command CLI, test integrazione completa
- What remains before the milestone is truly usable end-to-end: nothing — this is the final integration slice

## Tasks

- [ ] **T01: Cleanup cache durante uninstall** `est:20m`
  - Why: L'utente si aspetta che `npm uninstall` rimuova completamente il package e i suoi dati cached
  - Files: `package.json`, `src/cleanup.js` (new)
  - Do: Creare `src/cleanup.js` con funzione `cleanupQdrantCache()` che: (1) ferma eventuale processo Qdrant attivo (SIGTERM + kill dopo 5s); (2) rimuove directory `.gsd/qdrant/` completa; (3) rimuove directory cache npm `.cache/qdrant/` e `.cache/qdrant-web-ui/`. Aggiungere `"postuninstall": "node src/cleanup.js"` nel `scripts` array di package.json. Il postuninstall script è eseguito automaticamente da npm durante `npm uninstall gsd-qdrant-knowledge`. Se il processo Qdrant è ancora attivo, lo ferma prima di rimuovere la directory.
  - Verify: `test -s src/cleanup.js`
  - Done when: postuninstall script in package.json, cleanup rimuove directory cache e ferma processo Qdrant

- [ ] **T02: Migration guide da Docker a nativo** `est:30m`
  - Why: Utenti con installazioni Docker esistenti hanno dati in Docker volumes che vogliono migrare
  - Files: `MIGRATION.md` (new), `SETUP.md` (modified)
  - Do: Creare `MIGRATION.md` con: (1) istruzioni passo-a-passo per migrare da Docker a Qdrant nativo; (2) comando per fermare container Docker Qdrant; (3) comando per copiare dati da Docker volume a `.gsd/qdrant/storage/`; (4) verifica che i dati siano migrati correttamente (`curl localhost:6333/healthz`); (5) troubleshooting comune (permessi, path, conflitti). Aggiornare `SETUP.md` per menzionare che Docker non è più necessario e linkare la migration guide.
  - Verify: `test -s MIGRATION.md`
  - Done when: migration guide completa con tutti i passi, setup aggiornato

- [ ] **T03: Test integrazione end-to-end** `est:45m`
  - Why: Verificare che tutto funzioni insieme: CLI + MCP + Qdrant nativo + Web UI
  - Files: `tests/qdrant-integration.test.js`
  - Do: Creare `tests/qdrant-integration.test.js` con test Node.js che eseguono il ciclo completo: (1) avvio Qdrant nativo con process manager; (2) health check conferma pronto; (3) CLI sync indicizza un file di test; (4) MCP auto_retrieve recupera il dato indicizzato; (5) Web UI accessibile su `/dashboard`; (6) shutdown pulito. Usare un vero Qdrant (binario estratto dalla cache) per test reali. Il test deve funzionare su tutte le piattaforme. Se Qdrant è già attivo (Docker), riutilizzarlo.
  - Verify: `node --test tests/qdrant-integration.test.js`
  - Done when: tutti i test passano, ciclo completo verificato con Qdrant reale

- [ ] **T04: Documentazione aggiornata** `est:20m`
  - Why: La documentazione deve riflettere il nuovo stato: Docker non più necessario, Qdrant gestito automaticamente
  - Files: `README.md`, `SETUP.md`
  - Do: Aggiornare `README.md`: (1) sezione "Come funziona" — rimuovere riferimenti a Docker; (2) aggiungere sezione "Qdrant embedded" che spiega che Qdrant è gestito automaticamente; (3) aggiornare tabella features (rimuovere "Zero config" se non più applicabile, aggiungere "Qdrant embedded"); (4) aggiornare diagramma architettura. Aggiornare `SETUP.md`: (1) sezione "Avvia Qdrant" — rimuovere istruzioni Docker, aggiungere che Qdrant si avvia automaticamente; (2) aggiungere sezione "Troubleshooting" per problemi comuni (porta occupata, health check fallito); (3) linkare MIGRATION.md per utenti Docker esistenti.
  - Verify: `! grep -q "docker run" README.md`
  - Done when: README e SETUP aggiornati, zero riferimenti a "docker run", migration guide linkata

## Files Likely Touched

- `src/cleanup.js` (new)
- `MIGRATION.md` (new)
- `README.md` (modified)
- `SETUP.md` (modified)
- `package.json` (modified — postuninstall script)
- `tests/qdrant-integration.test.js` (new)
