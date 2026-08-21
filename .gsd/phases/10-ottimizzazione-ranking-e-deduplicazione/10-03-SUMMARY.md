---
id: S03
parent: M010
milestone: M010
provides:
  - Decisione informata su chunking size e token budget basata su benchmark reali
  - Dati comparativi di 4 configurazioni per future ottimizzazioni
  - Piano di implementazione per i cambiamenti di parametri
requires:
  []
affects:
  []
key_files:
  - .gsd/milestones/M010/slices/S03/S03-ANALYSIS.json
  - .gsd/milestones/M010/slices/S03/S03-BENCHMARK.json
  - .gsd/milestones/M010/slices/S03/S03-DECISION.md
  - tests/test-chunking-benchmark.js
key_decisions:
  - Chunking 1500/200 mantenuto come sweet spot confermato dal benchmark
  - Token budget raddoppiato da 4000 a 8000 per evitare trim aggressivo
  - maxCharsPerResult aumentato da 500 a 800 per catturare 64% del contenuto
  - MCP LIMIT ridotto da 30 a 15 per allineare al budget effettivo
  - Il vero collo di bottiglia è il trim del risultato, non la dimensione dei chunk
patterns_established:
  - 1500/200 è lo sweet spot per chunking semantico di codice JavaScript
  - Il trim a 500 chars taglia il 60% del contenuto — aumentare a 800 cattura il 64%
observability_surfaces:
  - S03-BENCHMARK.json: dati quantitativi delle 4 configurazioni per future regressioni
  - S03-ANALYSIS.json: mappatura completa dei parametri attuali sui file sorgente
drill_down_paths:
  - .gsd/milestones/M010/slices/S03/tasks/T01-SUMMARY.md
  - .gsd/milestones/M010/slices/S03/tasks/T02-SUMMARY.md
  - .gsd/milestones/M010/slices/S03/tasks/T03-SUMMARY.md
duration: ""
verification_result: passed
completed_at: 2026-06-05T15:44:46.365Z
blocker_discovered: false
---

# S03: Valutare chunking size e token budget

**Benchmark di 4 configurazioni chunking su 7 file reali (140K chars), decisione documentata: chunking 1500/200 mantenuto, token budget raddoppiato a 8000, maxCharsPerResult aumentato a 800, MCP LIMIT ridotto a 15**

## What Happened

## T01: Analisi configurazione chunking e token budget

Analisi completa dei parametri attuali mappata sui file sorgente reali del progetto (139.897 chars totali in 8 file).

**Parametri analizzati:**
- Chunking: QDRANT_CHUNK_MAX=1500, QDRANT_CHUNK_OVERLAP=200 (da gsd-qdrant-template.js syncToGsdMemory)
- Token budget: maxTokens=4000, maxCharsPerResult=500 (da re-ranking.js)
- CLI: score_threshold=0.78, LIMIT=5 (da cli.js)
- MCP: score_threshold=0.70, LIMIT=30 (da gsd-qdrant-mcp/index.js)

**Scoperta chiave:** Il vero collo di bottiglia non è la dimensione dei chunk ma il trim aggressivo del risultato. Con 500 chars per risultato e chunk da ~1250 net chars, il 60% del contenuto viene tagliato. Il CLI (5 risultati) usa solo 2500 chars di output potenziale ma ogni chunk ha 1250 chars → solo 40% del contenuto visibile.

## T02: Benchmark chunking size e token budget

Esecuzione del benchmark su 7 file sorgente reali con 4 configurazioni:

| Config | Total Chunks | Avg Size | Est. Embedding |
|--------|-------------|----------|----------------|
| 800/100 | 214 | 653 | 903 |
| 1500/200 (current) | 120 | 1180 | 1430 |
| 2000/250 | 93 | 1511 | 1761 |
| 3000/300 | 60 | 2249 | 2499 |

Tutti 4 test del benchmark passano: comparison, small-files, overlap, token-budget.

**Conferma:** 1500/200 è lo sweet spot — 120 chunks per 140K chars è un numero gestibile con buona copertura semantica. 800 crea troppi chunk (214), 3000 troppo pochi (60) con rischio di diluizione.

## T03: Documentare decisione chunking size e token budget

Decisione documentata in S03-DECISION.md con contesto, tradeoff, raccomandazione e piano di implementazione. Decisione salvata nel database GSD come D003.

**Raccomandazione finale:**
- Chunking: 1500/200 → **mantenere** (sweet spot confermato)
- Token budget: 4000 → **8000** (raddoppiato per contenere più risultati completi)
- maxCharsPerResult: 500 → **800** (64% coverage invece di 40%)
- CLI LIMIT: 5 → **mantenere** (appropriato per uso focalizzato)
- MCP LIMIT: 30 → **15** (allineare al budget effettivo)

## Verification

- Benchmark test: node --test tests/test-chunking-benchmark.js → 4/4 test passano (comparison, small-files, overlap, token-budget)
- S03-ANALYSIS.json: esiste, 7152 bytes, contiene tutti i parametri mappati e calcoli d'impatto
- S03-BENCHMARK.json: esiste, contiene dati comparativi di 4 configurazioni su 7 file
- S03-DECISION.md: esiste, non vuoto, documenta decisione con contesto, tradeoff, raccomandazione e piano di implementazione
- Decisione D003: salvata nel database GSD (verificata in .gsd/DECISIONS.md)
- Memory capture: MEM015 (gotcha sul trim aggressivo) e MEM016 (pattern dello sweet spot chunking)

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
