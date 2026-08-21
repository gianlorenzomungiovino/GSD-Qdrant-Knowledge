---
id: S01
parent: M010
milestone: M010
provides:
  - Verifica che MCP deduplica per project_id (max 2/project)
  - Documentazione del gap CLI source-based grouping
  - Test unitari per deduplicazione MCP e CLI
requires:
  []
affects:
  []
key_files:
  - tests/test-deduplication-analysis.js
  - tests/test-deduplication-mcp.js
  - tests/test-deduplication-cli.js
key_decisions:
  - MCP deduplica per project_id (max 2/project), CLI raggruppa per source (max 2/source) — design intenzionale
  - Il gap CLI non richiede azione in questo milestone
  - Test mock raggruppa sotto '__unknown__' ma non modifica oggetti originali
patterns_established:
  - (none)
observability_surfaces:
  - none
drill_down_paths:
  - .gsd/milestones/M010/slices/S01/tasks/T01-SUMMARY.md
  - .gsd/milestones/M010/slices/S01/tasks/T02-SUMMARY.md
  - .gsd/milestones/M010/slices/S01/tasks/T03-SUMMARY.md
duration: ""
verification_result: passed
completed_at: 2026-06-05T14:49:20.252Z
blocker_discovered: false
---

# S01: Verifica deduplicazione per project_id

**Verificata e documentata la deduplicazione per project_id nel MCP (max 2/project) e confermato il gap intenzionale nel CLI (source-based grouping)**

## What Happened

## Cosa è successo

### T01: Analisi deduplicazione MCP vs CLI
Analisi completa del codice sorgente per mappare la logica di deduplicazione nei due percorsi:
- **MCP** (`src/gsd-qdrant-mcp/index.js`, linee 311-320): implementa deduplicazione esplicita per project_id usando una Map + slice(0,2) per mantenere massimo 2 risultati per project_id
- **CLI** (`src/cli.js`, linee 570-580, funzione runContext()): usa searchPointGroups con group_by: 'source' e group_size: 2, raggruppando per file sorgente anziché per project_id
- Creato test `tests/test-deduplication-analysis.js` per verificare e documentare le differenze

### T02: Test unitario deduplicazione MCP
Verifica del test esistente `tests/test-deduplication-mcp.js`:
- Corretto un bug nell'assert del test 2 (filtra per !item.project_id invece di item.project_id === '__unknown__')
- Tutti e 5 i test passano: deduplicazione attiva, project_id mancanti, singolo progetto, nessun duplicate, input vuoto
- Test autonomo (nessun Qdrant o rete richiesto)

### T03: Verifica CLI context command e gap analysis
Analisi statica di `src/cli.js` che conferma:
- Il CLI usa esclusivamente source-based grouping (GROUP_SIZE=2)
- La variabile project_id è impostata ma usata solo nell'output JSON finale, mai per deduplicazione
- Il fallback (quando searchPointGroups non è supportato) usa anch'esso source-based dedup
- Creato test `tests/test-deduplication-cli.js` con 6 test che verificano il comportamento

### Conclusione
Il gap CLI (source-based) vs MCP (project_id-based) è un **design intenzionale**, non un bug. Il CLI è usato per testing locale su un singolo progetto, il MCP per retrieval cross-progetto dove la deduplicazione per project_id è necessaria per evitare il dominance di progetti grandi.

## Verification

Tutti i test verificati con node --test:
- tests/test-deduplication-analysis.js: ✅ pass (verifica MCP vs CLI dedup differences)
- tests/test-deduplication-mcp.js: ✅ pass (5/5 test, edge cases coperti)
- tests/test-deduplication-cli.js: ✅ pass (6/6 test, gap analysis verificata)
Nessuna regressione nel codice esistente. Nessun cambiamento ai file sorgente — il milestone S01 è puramente di verifica.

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

Il CLI context command non ha deduplicazione per project_id — usa solo source-based grouping. Questo è un design intenzionale (CLI per contesto locale), ma significa che se un utente usa il CLI per confrontare risultati tra progetti, lo stesso project_id potrebbe apparire più di 2 volte. Non richiede azione in questo milestone.

## Follow-ups

S02: Ridurre crossProjectBoost da 0.12 a 0.06 (dipende da S01 completato)

## Files Created/Modified

None.
