---
id: T04
parent: S01
milestone: M011
key_files:
  - src/gsd-qdrant-template.js
key_decisions:
  - Template usa composite score locale invece di score_threshold Qdrant — consistente con CLI e MCP
  - Fallback a 0.48 attivato quando < 2 risultati sopra 0.70 — zero risultati persi
duration: 
verification_result: passed
completed_at: 2026-06-06T13:04:38.003Z
blocker_discovered: false
---

# T04: Template searchWithContext unificato con composite score (0.70/0.48) — zero risultati persi dal raw filtering

**Template searchWithContext unificato con composite score (0.70/0.48) — zero risultati persi dal raw filtering**

## What Happened

Aggiornato src/gsd-qdrant-template.js per usare il composite score invece del raw score threshold.

Cambiamenti:
1. Importato calculateCompositeScore da ./re-ranking.js
2. Sostituito default threshold 0.60 con 0.70 (primario) / 0.48 (fallback) — consistente con CLI e MCP
3. Rimosso score_threshold dalla chiamata Qdrant prefetch (ora il filtering avviene dopo il calcolo composite)
4. Aggiunto calcolo composite score per ogni hit con la stessa formula: 0.6×similarity + 0.15×recency + 0.05×importance + boosts
5. Aggiunta logica fallback: se < 2 risultati sopra 0.70, ritenta con 0.48
6. Risultati ordinati per composite score decrescente e restituiti con score: hit.compositeScore

Verifica:
- node require crash: ✅ passato
- 15 test re-ranking: ✅ passati
- Formula composite score funziona correttamente (sim=0.8 → score=0.78)

## Verification

Template loads without errors, composite score formula produces expected results, all re-ranking tests pass

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node -e "require('./src/gsd-qdrant-template.js'); console.log('OK')"` | 0 | ✅ pass | 150ms |
| 2 | `npx jest src/re-ranking.test.js` | 0 | ✅ pass | 3500ms |
| 3 | `node -e "const cs=require('./src/re-ranking.js').calculateCompositeScore; console.log(cs({similarity:0.8,timestamp:Date.now(),importance:3,reusable:true,projectId:'test',callerProjectId:'test'}).toFixed(4))"` | 0 | ✅ pass | 100ms |

## Deviations

None

## Known Issues

None

## Files Created/Modified

- `src/gsd-qdrant-template.js`
