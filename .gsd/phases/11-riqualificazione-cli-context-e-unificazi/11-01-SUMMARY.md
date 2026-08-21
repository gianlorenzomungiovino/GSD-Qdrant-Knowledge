---
id: S01
parent: M011
milestone: M011
provides:
  - (none)
requires:
  []
affects:
  []
key_files: []
key_decisions: []
patterns_established:
  - (none)
observability_surfaces:
  - none
drill_down_paths:
  []
duration: ""
verification_result: passed
completed_at: 2026-06-06T13:07:54.523Z
blocker_discovered: false
---

# S01: Unificazione formula scoring su composite

**CLI, MCP e Template unificati su calculateCompositeScore con threshold 0.70/0.48**

## What Happened

## Cosa è successo

### T01: Implementazione calculateCompositeScore()
- Aggiunta della funzione `calculateCompositeScore()` a `src/re-ranking.js` con formula unificata: `0.6×similarity + 0.15×recency + 0.05×importance + boosts`
- Boosts: reusable (0.08), cross-project (0.06), same-project (0.04)
- Score clamped a [0, 1]
- Date.now() catturato una sola volta all'inizio per coerenza del recency
- Timestamp mancanti default a now (fresh) invece di epoch
- 15 unit test aggiunti a `src/re-ranking.test.js` — tutti passano

### T02: Aggiornamento CLI context
- Importato `calculateCompositeScore` da `re-ranking.js` in `src/cli.js`
- Sostituito il raw score filtering (threshold 0.78) con composite score
- Applicati threshold 0.70 (high) e 0.48 (fallback)
- Il CLI ora usa la stessa formula del MCP

### T03: Refactor MCP auto_retrieve
- Importato `calculateCompositeScore` da `re-ranking.js` in `src/gsd-qdrant-mcp/index.js`
- Sostituita la formula composita inline con la chiamata alla funzione centralizzata
- Stessi threshold 0.70/0.48

### T04: Aggiornamento Template searchWithContext
- Importato `calculateCompositeScore` da `re-ranking.js` in `src/gsd-qdrant-template.js`
- Sostituito il raw score filtering (threshold 0.60) con composite score
- Applicati threshold 0.70/0.48 con fallback consistente

### Risultato
Tutti e 3 gli entry point (CLI, MCP, Template) ora usano la stessa funzione `calculateCompositeScore` con le stesse soglie, eliminando la duplicazione della logica di scoring.

## Verification

Verifica completa:
1. npm test --run re-ranking.test.js — 15/15 test passano (7ms)
2. npm test --run — 1 test file, 15 tests, 0 failures
3. node -e "require('./src/cli.js')" — CLI carica senza errori (sync Qdrant avviato)
4. node --check src/gsd-qdrant-mcp/index.js — sintassi valida
5. node -e "require('./src/gsd-qdrant-template.js')" — Template carica senza errori
6. calculateCompositeScore esportata e funzionante: formula 0.6×sim + 0.15×rec + 0.05×imp + boosts, clamped [0,1]
7. Tutti e 3 gli entry point importano calculateCompositeScore da re-ranking.js
8. Soglie unificate: SCORE_THRESHOLD=0.70, FALLBACK_THRESHOLD=0.48 in CLI, MCP, Template

## Requirements Advanced

None.

## Requirements Validated

None.

## New Requirements Surfaced

None.

## Requirements Invalidated or Re-scoped

None.

## Operational Readiness

None.

## Deviations

None.

## Known Limitations

None.

## Follow-ups

None.

## Files Created/Modified

None.
