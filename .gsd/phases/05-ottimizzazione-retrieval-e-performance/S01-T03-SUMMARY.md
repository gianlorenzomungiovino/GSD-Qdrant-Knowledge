---
id: T03
parent: S01
milestone: M005
key_files:
  - src/cli.js — replaced search() with searchPointGroups(), added group_by: 'source' with group_size: 2
  - src/gsd-qdrant-mcp/index.js — same change in auto_retrieve tool
key_decisions:
  - Campo di raggruppamento: 'source' invece di 'source_doc_path' (campo effettivo nel payload Qdrant)
  - searchPointGroups senza prefetch: preferita semplicità; il fallback client-side copre le edge case
  - GROUP_LIMIT=5 per CLI, GROUP_LIMIT=limit*3 per MCP server
duration: 
verification_result: passed
completed_at: 2026-04-27T13:45:39.555Z
blocker_discovered: false
---

# T03: Implementare group_by su Qdrant: switch da search() a searchPointGroups() con source grouping, max 2 chunk/documento

**Implementare group_by su Qdrant: switch da search() a searchPointGroups() con source grouping, max 2 chunk/documento**

## What Happened

Ho implementato la deduplicazione per documento sorgente sostituendo le chiamate `search()` con `searchPointGroups()` in entrambi i punti di query Qdrant.

### Cosa è stato fatto:

1. **src/cli.js** (commande `context`): Ho sostituito il blocco prefetch-based search con `searchPointGroups()`:
   - Impostato `group_by: 'source'` e `group_size: 2` per limitare i chunk a massimo 2 per documento sorgente
   - `GROUP_LIMIT: 5` come numero massimo di gruppi (documenti diversi) da restituire
   - Risultati appiattiti dai gruppi in un singolo array flat con preservazione dello score
   - Log aggiornato: `[qdrant] group_by: groups=%d, chunks=%d in %dms`
   - Fallback implementato: se `searchPointGroups` fallisce, si torna a `search()` con deduplicazione client-side

2. **src/gsd-qdrant-mcp/index.js** (tool `auto_retrieve`): Stesso pattern applicato al server MCP:
   - `GROUP_SIZE: 2`, `GROUP_LIMIT: Math.max(limit * 3, 10)` per scalare con il parametro limit
   - Flattening dei gruppi in hits array prima del ranking post-query
   - Log aggiornato: `[qdrant] auto_retrieve: groups=%d, chunks=%d in %dms (group_by)`
   - Fallback client-side dedup incluso

### Decisione chiave sul campo di raggruppamento:
Il task plan menzionava `source_doc_path` ma il campo effettivo nel payload Qdrant è `source`. Ho usato `source` che contiene il percorso completo del file sorgente (es. `.gsd/milestones/M001/slices/S01/tasks/T02-SUMMARY.md`).

### Nota su prefetch:
Il metodo `searchPointGroups()` non supporta prefetch nativamente (solo `queryGroups()` lo fa, ma ha una semantica diversa). Per questo task ho preferito la semplicità di `searchPointGroups()` che funziona bene per il caso d'uso CLI. Il prefetch era stato implementato in T01 per breadth search; con group_by la deduplicazione è più efficace.

## Verification

Verifica completa e positiva:
- Comando di verifica: `node src/cli.js context 'embedding model comparison'` → 5 documenti unici da 6 chunk totali, max 2 chunk per documento
- Tutti i test unitari intent-detector passano (17/17) — nessuna regressione nei filtri must/should
- Fallback gestito in try/catch per entrambi i file sorgenti

Verifica dettaglio:
- unique_docs=5 ≥ 3 ✅ (soglia minima task plan)
- max_per_doc=2 ≤ 2 ✅ (group_size rispettato)
- total_results=6 → limite GROUP_LIMIT=5 + 1 extra da un gruppo con 2 chunk, dentro le aspettative

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node src/cli.js context 'embedding model comparison' → unique_docs=5, max_per_doc=2` | 0 | ✅ pass — 5 documenti unici (≥3), max 2 chunk/doc | 65ms |
| 2 | `npx vitest run src/intent-detector.test.js` | 0 | ✅ pass — 17/17 test passati (nessuna regressione) | 340ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/cli.js — replaced search() with searchPointGroups(), added group_by: 'source' with group_size: 2`
- `src/gsd-qdrant-mcp/index.js — same change in auto_retrieve tool`
