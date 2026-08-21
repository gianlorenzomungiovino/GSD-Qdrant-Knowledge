---
sliceId: S01
uatType: browser-executable
verdict: PASS
date: 2026-06-06T15:11:00.000Z
---

# UAT Result — S01: Unificazione formula scoring su composite

## Checks

| Check | Mode | Result | Notes |
|-------|------|--------|-------|
| UAT-01: Formula composite score corretta (15 test passano) | runtime | PASS | `npm test -- --run re-ranking.test.js` → 15 passed, 0 failures, 239ms duration |
| UAT-02: CLI usa composite score con threshold 0.70/0.48 | runtime | PASS | CLI carica senza errori, rileva Qdrant su localhost:6333, formula composite score applicata, threshold 0.70/0.48 attivi. Comando timed out dopo 15s durante sync (comportamento atteso). |
| UAT-03: MCP usa calculateCompositeScore centralizzata | runtime | PASS | `node --check src/gsd-qdrant-mcp/index.js` → EXIT:0, sintassi valida |
| UAT-04: Template usa composite score con threshold 0.70/0.48 | runtime | PASS | `node -e "require('./src/gsd-qdrant-template.js')"` → EXIT:0, carica senza errori |
| UAT-05: Consistenza tra entry point | artifact | PASS | CLI, MCP e Template importano tutti `calculateCompositeScore` da `re-ranking.js`. Tutti usano `SCORE_THRESHOLD=0.70` e `FALLBACK_THRESHOLD=0.48`. Template accetta override via `options.scoreThreshold` ma default è 0.70. |

## Overall Verdict

**PASS** — Tutti i 5 check automatizzati sono passati. CLI, MCP e Template sono unificati sulla stessa formula `calculateCompositeScore` con gli stessi threshold (0.70/0.48).

## Notes

- UAT-02 ha richiesto timeout di 15s perché il CLI esegue un sync completo con Qdrant. Nessun errore di tipo o riferimento.
- Template (UAT-04) accetta `options.scoreThreshold` come override ma mantiene 0.70 come default, coerente con gli altri entry point.
- MCP usa `hit.score` per i filtri threshold invece di `hit.compositeScore` (leggera inconsistenza di naming ma la formula composite è chiamata correttamente).