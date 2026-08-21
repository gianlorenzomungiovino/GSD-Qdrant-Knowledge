---
id: T01
parent: S03
milestone: M010
key_files:
  - .gsd/milestones/M010/slices/S03/S03-ANALYSIS.json
key_decisions:
  - Formula token estimation: text.length / 4 (da re-ranking.js)
  - Metadata overhead stimato a ~250 chars per chunk (da buildChunkedCodeText)
  - 93 chunks totali stimati per 139,897 chars di sorgente
  - 500 chars per result = 40% coverage del contenuto netto per chunk
duration: 
verification_result: passed
completed_at: 2026-06-05T15:29:20.280Z
blocker_discovered: false
---

# T01: Analisi completa dei parametri chunking (1500/200) e token budget (4000/500) mappata sui file sorgente reali

**Analisi completa dei parametri chunking (1500/200) e token budget (4000/500) mappata sui file sorgente reali**

## What Happened

Lettura e analisi di tutti e 4 i file sorgente:

1. **src/gsd-qdrant-template.js** — Chunking: QDRANT_CHUNK_MAX=1500, QDRANT_CHUNK_OVERLAP=200. Strategia: boundary detection su function/class/const=arrow, search window 40%-85%, 2 lines context prima del boundary, fallback hard cut a 85% con newline adjustment. Embedding text: buildChunkedCodeText() aggiunge ~250 chars di metadata (project, path, language, kind, symbols, comments, exports, imports, chunk position).

2. **src/cli.js** — Thresholds: SCORE_THRESHOLD=0.78, FALLBACK_THRESHOLD=0.55, LIMIT=5, GROUP_SIZE=2. Token budget: maxTokens=4000, maxCharsPerResult=500.

3. **src/re-ranking.js** — Token budget implementation: estimateTokens usa formula text.length/4. trimResultsByTokenBudget tronca content/text a maxCharsPerResult (500) quando superati i maxTokens (4000).

4. **src/gsd-qdrant-mcp/index.js** — Thresholds: SCORE_THRESHOLD=0.70, FALLBACK_THRESHOLD=0.48, LIMIT=30. Stesso token budget (4000/500).

**Calcoli impatto sui file reali del progetto:**
- Totale: 139,897 chars in 8 file sorgente
- Stima ~93 chunks totali (1500 max chars, net ~1250 dopo metadata)
- ~34,974 tokens totali stimati
- CLI: 5 risultati × 500 chars = 2,500 chars (40% coverage per chunk)
- MCP: 30 risultati × 500 chars = 15,000 chars (budget 4000 tokens = ~1000 chars totali → trimming aggressivo)

**Chiave:** 500 chars/truncates ~60% del contenuto per chunk. Il bottleneck non è il chunking ma il token budget + maxCharsPerResult troppo restrittivo.

Risultati scritti in S03-ANALYSIS.json con tutti i parametri mappati, strategia documentata, e calcoli d'impatto.

## Verification

File S03-ANALYSIS.json creato e verificato: esiste ed è non-empty (7152 bytes). Contiene tutti i parametri mappati, la strategia di chunking documentata, e i calcoli d'impatto sui file sorgente reali.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `test -s .gsd/milestones/M010/slices/S03/S03-ANALYSIS.json` | 0 | ✅ pass | 2ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `.gsd/milestones/M010/slices/S03/S03-ANALYSIS.json`
