---
id: T03
parent: S01
milestone: M010
key_files:
  - tests/test-deduplication-cli.js
key_decisions:
  - Il gap CLI (source-based) vs MCP (project_id-based) è intenzionale — CLI per contesto locale, MCP per retrieval cross-progetto
  - Non serve aggiungere project_id dedup al CLI in questo milestone
duration: 
verification_result: passed
completed_at: 2026-06-05T14:46:40.475Z
blocker_discovered: false
---

# T03: Verifica CLI context command: conferma gap source-based vs project_id dedup, test 6/6 pass

**Verifica CLI context command: conferma gap source-based vs project_id dedup, test 6/6 pass**

## What Happened

Analisi completa del CLI context command in src/cli.js per verificare la deduplicazione per project_id.

**Risultato della verifica:**
- Il CLI `runContext()` usa `group_by: 'source'` (max 2 chunk per file sorgente), NON `project_id`
- La variabile `project_id` è impostata ma usata SOLO nell'output JSON finale, mai per deduplicazione
- Il fallback (quando searchPointGroups non è supportato) usa anch'esso source-based dedup (`sourceCounts[src]`)
- GROUP_SIZE=2 è coerente in entrambi i percorsi (primitivo e fallback)

**Gap analysis:**
- **CLI**: groups by source file → corretto per uso locale (l'utente cerca nel proprio progetto)
- **MCP**: groups by project_id → necessario per retrieval cross-progetto (evita dominance di un progetto grande)
- Questo è un **design intenzionale**, non un bug. Il CLI è usato per testing locale, il MCP per agent cross-project.

**Conclusione:** Il gap CLI è accettabile e non richiede azione in questo milestone. Il CLI è progettato per contesto locale per-file, il MCP per contesto cross-progetto per-project.

**Test creati:** `tests/test-deduplication-cli.js` — 6 test che verificano:
1. CLI groups by source, NOT project_id
2. CLI has no project_id dedup logic
3. project_id var exists but only for output
4. GROUP_SIZE=2 for source grouping
5. Fallback uses source-based dedup
6. CLI vs MCP gap documented

## Verification

Verifica completa del gap CLI context command: analisi statica del codice sorgente in src/cli.js che conferma l'assenza di deduplicazione per project_id e l'uso esclusivo di source-based grouping. 6 test unitari creano e verificano il comportamento. Tutti i 6 test passano. I 5 test MCP esistenti continuano a passare (nessun regression).

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node --test tests/test-deduplication-cli.js` | 0 | ✅ pass | 73ms |
| 2 | `node --test tests/test-deduplication-mcp.js` | 0 | ✅ pass | 70ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `tests/test-deduplication-cli.js`
