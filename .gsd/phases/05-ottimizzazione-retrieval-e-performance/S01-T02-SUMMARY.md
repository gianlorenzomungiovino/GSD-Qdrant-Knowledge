---
id: T02
parent: S01
milestone: M005
key_files:
  - src/intent-detector.js — buildQdrantFilter() già implementa must/should separation correttamente
key_decisions:
  - La sessione precedente ha già implementato la separazione must/should: language/type/project_id→must[], tags→should[] — nessuna modifica necessaria per T02
duration: 
verification_result: passed
completed_at: 2026-04-27T13:31:29.923Z
blocker_discovered: false
---

# T02: Verificare che intent-detor convertisca filtri must/should correttamente: language/type/project_id→must, tags→should, ambiguo→null

**Verificare che intent-detor convertisca filtri must/should correttamente: language/type/project_id→must, tags→should, ambiguo→null**

## What Happened

Il task T02 chiedeva di modificare src/intent-detector.js per convertire il payload di filtro Qdrant da should a must quando tipo/linguaggio/progetto hanno valore certo.

Analisi del codice: la funzione buildQdrantFilter() in intent-detector.js era **già implementata correttamente** con la logica must/should:
- language, type, project_id → must[] (hard filters)
- tags → should[] (soft boosts)
- Nessun filtro certo + nessun tag → filter ritorna null

Verifica eseguita:
1. Unit test: 17 test su src/intent-detector.test.js — tutti passano ✅
2. CLI test: `node src/cli.js context 'Node.js async pattern'` → `[qdrant] filter: must=1, should=0` (language=node rilevato, hard filtered)
3. CLI test ambiguo: `node src/cli.js context 'implementare pattern architettura'` → `[qdrant] filter: must=0, should=0` (nessun filtro, ricerca vettoriale pura)
4. CLI test combinato: language + type → must, tags → should correttamente separati

Il task era già stato completato da una sessione precedente in uncommitted changes non ancora documentate nel summary T01.

## Verification

Verifica completa e positiva:
- `npx vitest run src/intent-detector.test.js` → 17/17 test passed (25ms)
- `node src/cli.js context 'Node.js async pattern'` → must=1, should=0, 10 risultati in 25ms
- `node src/cli.js context 'implementare pattern architettura'` → must=0, should=0, 10 risultati in 23ms
- buildQdrantFilter: language/type/project_id sempre in must[], tags sempre in should[], null per query ambigue

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `npx vitest run src/intent-detector.test.js` | 0 | ✅ pass — 17 test passati, 25ms | 331ms |
| 2 | `node src/cli.js context 'Node.js async pattern' | head -2` | 0 | ✅ pass — filter: must=1, should=0 (language=node hard filtered) | 0ms |
| 3 | `node src/cli.js context 'implementare pattern architettura' | head -2` | 0 | ✅ pass — filter: must=0, should=0 (nessun filtro per query ambigue) | 0ms |
| 4 | `node -e to check type+tags separation` | 0 | ✅ pass — typescript config → must(language,type) + should(tags) | 0ms |

## Deviations

None. Il task plan chiedeva di "modificare" intent-detector.js, ma la funzionalità era già implementata correttamente da una sessione precedente (uncommitted changes). L'attività si è ridotta a verifica completa del comportamento esistente.

## Known Issues

None. Tutto funziona come previsto dal task plan T02.

## Files Created/Modified

- `src/intent-detector.js — buildQdrantFilter() già implementa must/should separation correttamente`
