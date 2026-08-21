---
id: S04
parent: M010
milestone: M010
provides:
  - Decisione documentata su thresholds unificati 0.70/0.48 composite
  - 30 test unitari statici su thresholds e scoring formula
  - UAT con 6 test per validazione qualitativa con dati reali
requires:
  []
affects:
  []
key_files:
  - .gsd/milestones/M010/slices/S04/S04-DECISION.md
  - tests/test-thresholds.js
key_decisions:
  - Unificazione su formula composita MCP con threshold 0.70/0.48
  - No configurabilità via env var per ora
  - Gap 0.22 primary→fallback è appropriato
patterns_established:
  - Composite scoring formula: raw*0.6 + (1-recency)*0.15 + (importance/5)*0.05 + boosts
  - Gap primary/fallback = ~0.22 copre effetto boosts senza false positività
observability_surfaces:
  - S04-DECISION.md documenta mappatura completa thresholds e formula impatt
drill_down_paths:
  - .gsd/milestones/M010/slices/S04/tasks/T01-SUMMARY.md
  - .gsd/milestones/M010/slices/S04/tasks/T02-SUMMARY.md
duration: ""
verification_result: passed
completed_at: 2026-06-05T16:13:08.861Z
blocker_discovered: false
---

# S04: Valutare thresholds di ricerca

**Analisi documentata dei thresholds e unificazione su formula composita MCP 0.70/0.48 con 30 test unitari**

## What Happened

## T01: Analisi thresholds e scoring formula

Ho mappato tutti i valori di threshold dai 3 file sorgente:
- **CLI** (cli.js): 0.78/0.55 su raw Qdrant scores con boosts post-filter
- **MCP** (gsd-qdrant-mcp/index.js): 0.70/0.48 su composite score con formula 0.6×similarity + 0.15×recency + 0.05×importance + boosts
- **Template** (gsd-qdrant-template.js): 0.60 su raw score senza boosts né fallback

Ho scoperto un gap critico: CLI filtra sul raw score PRIMA dei boosts, quindi un risultato con 0.75 raw viene scartato anche se i boosts lo porterebbero a 0.90+. Il MCP usa invece il composite score che è più accurato.

Ho calcolato l'impatto della scoring formula su 12 livelli di raw similarity (0.40-0.95) e verificato che il gap primary→fallback di ~0.22 è appropriato perché copre l'effetto dei boosts (max ~0.33) senza creare false positività.

Ho valutato la configurabilità via env var e raccomandato NO per ora — i valori sono ben calibrati.

Ho prodotto S04-DECISION.md (8295 byte) con raccomandazione di unificare tutti e 3 gli entry point sulla formula composita del MCP con threshold 0.70/0.48.

## T02: Test unitari thresholds

Creato tests/test-thresholds.js con 30 test in 5 suite:
1. **Thresholds hardcoded — static analysis** (4 test): verifica analisi statica dei sorgenti
2. **Fallback activation logic** (6 test): simula la logica filter+fallback
3. **Scoring formula con thresholds** (6 test): verifica formula composita MCP con best/worst case
4. **Edge cases** (9 test): recency boost, symbol boost, max boost combinato
5. **Threshold gap analysis** (5 test): verifica gap CLI/MCP, consistenza, assenza fallback template

Tutti i 30 test passano in 95ms. Test mock/static analysis — nessun Qdrant o rete richiesto.

## Decisioni chiave
- Unificazione su formula composita MCP con threshold 0.70/0.48
- No configurabilità via env var per ora
- Gap 0.22 primary→fallback è appropriato
- Salvato come decisione D004 nel database GSD

## Verification

Verificato che S04-DECISION.md esiste ed è non vuoto (8295 byte). Tutti i 30 test unitari in tests/test-thresholds.js passano (5 suite, 0 fallimenti, 95ms). Decisione salvata nel database GSD come D004. Due memories catturate: MEM018 (gotcha CLI raw filter) e MEM019 (convention threshold compositi).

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

La decisione di unificazione su formula composita MCP (0.70/0.48) è documentata ma non ancora implementata — richiede modifiche a CLI e Template. I test unitari sono statici/mock e non verificano il comportamento con dati reali Qdrant. La mancanza di configurabilità via env var è una scelta deliberata ma potrebbe essere un problema per progetti con corpus atipici.

## Follow-ups

- Implementare unificazione: spostare formula composita in re-ranking.js e usarla in CLI e Template
- Allineare CLI a 0.70/0.48 composite (attualmente 0.78/0.55 raw)
- Allineare Template a 0.70/0.48 composite (attualmente 0.60 raw)
- Valutare se aggiungere configurabilità env var dopo raccolta casi d'uso reali

## Files Created/Modified

None.
