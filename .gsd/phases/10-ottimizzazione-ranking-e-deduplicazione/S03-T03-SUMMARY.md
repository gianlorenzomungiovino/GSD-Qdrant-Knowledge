---
id: T03
parent: S03
milestone: M010
key_files:
  - .gsd/milestones/M010/slices/S03/S03-DECISION.md
key_decisions:
  - Chunking 1500/200 mantenuto come sweet spot
  - Token budget raddoppiato da 4000 a 8000
  - maxCharsPerResult aumentato da 500 a 800 per catturare 64% del contenuto
  - MCP LIMIT ridotto da 30 a 15 per allineare al budget effettivo
duration: 
verification_result: passed
completed_at: 2026-06-05T15:41:51.093Z
blocker_discovered: false
---

# T03: Decisione documentata: chunking 1500/200 mantenuto, token budget raddoppiato a 8000, maxCharsPerResult aumentato a 800, MCP LIMIT ridotto a 15

**Decisione documentata: chunking 1500/200 mantenuto, token budget raddoppiato a 8000, maxCharsPerResult aumentato a 800, MCP LIMIT ridotto a 15**

## What Happened

Letto i file di input: S03-ANALYSIS.json (analisi configurazione), S03-BENCHMARK.json (dati benchmark 4 configurazioni), e i sorgenti src/gsd-qdrant-template.js, src/cli.js, src/re-ranking.js per verificare i parametri attuali.\n\nAnalisi dei tradeoff:\n- 800/100: 186 chunks, troppo piccoli (avg 640 chars), overhead elevato\n- 1500/200 (current): 100 chunks, avg 1190 chars — sweet spot confermato\n- 2000/250: 79 chunks, avg 1507 chars — buona ma margine minimo su 1500\n- 3000/300: 54 chunks, avg 2205 chars — rischio diluizione semantica\n\nProblema critico identificato: maxCharsPerResult a 500 taglia il 60% del contenuto medio del chunk (1250 net chars). Token budget 4000 insufficiente per MCP con LIMIT=30.\n\nDecisione finale:\n- Chunking: 1500/200 (mantenuto)\n- Token budget: 4000 → 8000\n- maxCharsPerResult: 500 → 800\n- CLI LIMIT: 5 (invariato)\n- MCP LIMIT: 30 → 15\n\nLa decisione è stata salvata in S03-DECISION.md e registrata come decisione GSD D003.\n\nPiano di implementazione: modificare src/re-ranking.js (default maxTokens 8000, maxCharsPerResult 800), src/cli.js (aggiungere costanti TOKEN_BUDGET e MAX_CHARS_PER_RESULT), src/gsd-qdrant-mcp/index.js (LIMIT 15).

## Verification

S03-DECISION.md esiste ed è non vuoto (verificato con test -s). Decisione salvata nel database GSD come D003.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `test -s .gsd/milestones/M010/slices/S03/S03-DECISION.md` | 0 | ✅ pass | 5ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `.gsd/milestones/M010/slices/S03/S03-DECISION.md`
