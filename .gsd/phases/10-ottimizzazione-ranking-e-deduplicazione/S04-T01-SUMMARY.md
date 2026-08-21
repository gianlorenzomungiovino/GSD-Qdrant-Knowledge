---
id: T01
parent: S04
milestone: M010
key_files:
  - .gsd/milestones/M010/slices/S04/S04-DECISION.md
key_decisions:
  - Unificazione su formula composita MCP con threshold 0.70/0.48
  - No configurabilità via env var per ora
  - Gap 0.22 primary→fallback è appropriato
duration: 
verification_result: passed
completed_at: 2026-06-05T15:57:11.964Z
blocker_discovered: false
---

# T01: Analisi completa dei 3 entry point thresholds, calcoli d'impatto della scoring formula, e raccomandazione di unificazione su 0.70/0.48 composite

**Analisi completa dei 3 entry point thresholds, calcoli d'impatto della scoring formula, e raccomandazione di unificazione su 0.70/0.48 composite**

## What Happened

Ho mappato tutti i valori di threshold dai 3 file sorgente: CLI (cli.js) usa 0.78/0.55 su raw Qdrant scores con boosts post-filter; MCP (gsd-qdrant-mcp/index.js) usa 0.70/0.48 su composite score con formula 0.6×similarity + 0.15×recency + 0.05×importance + boosts; Template (gsd-qdrant-template.js) usa 0.60 su raw score senza boosts né fallback.

Ho calcolato l'impatto della scoring formula su 12 livelli di raw similarity (0.40-0.95) mostrando come ogni entry point si comporta in best/avg/worst case. Il gap primary→fallback di ~0.22 è appropriato perché copre l'effetto dei boosts (max ~0.33) senza creare false positività.

Ho valutato la configurabilità via env var e raccomandato NO per ora — i valori sono ben calibrati e la configurazione andrebbe aggiunta solo con casi d'uso reali.

Raccomandazione finale: unificare tutti e 3 gli entry point sulla formula composita del MCP con threshold 0.70/0.48, centralizzando la formula in re-ranking.js.

Decisione salvata nel database GSD come D004.

## Verification

Verificato che S04-DECISION.md esiste ed è non vuoto (8116 byte). Decisione salvata nel database GSD come D004.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `test -f .gsd/milestones/M010/slices/S04/S04-DECISION.md && test -s .gsd/milestones/M010/slices/S04/S04-DECISION.md && echo VERIFIED` | 0 | ✅ pass | 15ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `.gsd/milestones/M010/slices/S04/S04-DECISION.md`
