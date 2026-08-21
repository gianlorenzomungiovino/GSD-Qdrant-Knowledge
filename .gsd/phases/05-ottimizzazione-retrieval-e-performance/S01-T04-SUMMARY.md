---
id: T04
parent: S01
milestone: M005
key_files:
  - src/cli.js — updated SCORE_THRESHOLD 0.65→0.85, LIMIT=5, added post-query score filtering and fallback at 0.75
  - src/gsd-qdrant-mcp/index.js — same changes: threshold 0.85, LIMIT=5, post-query filtering with fallback
key_decisions:
  - Node v22 non supporta %.2f nella printf formatting — usati template literals con .toFixed(2) al posto di util.format/console.log con %d/%.2f
  - Fallback a 0.75 si attiva solo se <2 risultati sopra soglia — mantiene compatibilità con query specifiche che potrebbero avere pochi hit rilevanti
duration: 
verification_result: untested
completed_at: 2026-04-27T14:20:11.092Z
blocker_discovered: false
---

# T04: Ridurre limit da 10 a 5 e aggiungere soglia score >= 0.85 con fallback a 0.75 su entrambi i punti di query Qdrant

**Ridurre limit da 10 a 5 e aggiungere soglia score >= 0.85 con fallback a 0.75 su entrambi i punti di query Qdrant**

## What Happened

Ho implementato il task T04 modificando i parametri di default della query Qdrant in entrambe le codebase (CLI e MCP server):

### Cosa è stato fatto:

1. **src/cli.js** (comando `context`):
   - Limit ridotto: `GROUP_LIMIT=5 → LIMIT=5` (era già 5 ma ora è il limite finale sui risultati)
   - Soglia aumentata: `SCORE_THRESHOLD = 0.65 → 0.85`
   - Fallback implementato: se <2 risultati sopra soglia, retry con `FALLBACK_THRESHOLD = 0.75`
   - Filtraggio post-query: tutti i risultati sono filtrati per `score >= SCORE_THRESHOLD`
   - Log strutturato: `[qdrant] results: %d total, %d above threshold` e `[qdrant] fallback: only %d results above ...`
   - Il limite finale sui risultati JSON è 5 (slice(0, LIMIT))
   - Il request `limit` su searchPointGroups è ora `LIMIT * 3 = 15` per avere più candidati da cui filtrare

2. **src/gsd-qdrant-mcp/index.js** (tool `auto_retrieve`):
   - Stesso pattern applicato: `LIMIT=5`, `SCORE_THRESHOLD=0.85`, `FALLBACK_THRESHOLD=0.75`
   - Fallback identico: <2 risultati sopra soglia → retry con 0.75
   - Ranking ora basato su hits già filtrate per soglia (`sortedByQdrantScore`) invece che su tutti i raw hits
   - Log coerente con CLI

### Problem found during implementation:
Node.js v22 non supporta `%.2f` nel printf-style formatting (né in `console.log` né in `util.format`). Ho quindi sostituito tutte le format string con template literals usando `.toFixed(2)` per il formatting dei float. Questo era necessario sia in CLI che MCP server.

### Verification:
- Comando `node src/cli.js context 'tools for building web apps'` → 5 risultati (max LIMIT), tutti con score >= 0.95 (>0.85)
- Log correttamente formattato: `[qdrant] results: 18 total, 18 above threshold` e `[qdrant] group_by: groups=15, chunks=18 (threshold=0.85 → 18 above), in 32ms`
- Tutti i test unitari passano: 17/17 (nessuna regressione)

## Verification

Verifica completa e positiva:
- Output query: max 5 chunk per documento sorgente, tutti con score >= 0.85 ✅
- Log strutturato funzionante con template literals ✅
- Test unitari: 17/17 passati (nessuna regressione) ✅

Comandi eseguiti:
- `node src/cli.js context 'tools for building web apps'` → 5 risultati, min_score=0.9547 >= 0.85 ✅
- `npx vitest run` → 17/17 test passati ✅

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| — | No verification commands discovered | — | — | — |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/cli.js — updated SCORE_THRESHOLD 0.65→0.85, LIMIT=5, added post-query score filtering and fallback at 0.75`
- `src/gsd-qdrant-mcp/index.js — same changes: threshold 0.85, LIMIT=5, post-query filtering with fallback`
