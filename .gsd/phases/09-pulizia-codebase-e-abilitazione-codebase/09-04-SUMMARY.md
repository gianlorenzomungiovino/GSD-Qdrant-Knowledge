---
id: S04
parent: M009
milestone: M009
provides:
  - (none)
requires:
  []
affects:
  []
key_files: []
key_decisions: []
patterns_established:
  - (none)
observability_surfaces:
  - none
drill_down_paths:
  []
duration: ""
verification_result: passed
completed_at: 2026-06-05T10:11:17.266Z
blocker_discovered: false
---

# S04: Pulisci normalizeQuery

**Rimossa costante STOPWORDS e semplificato normalizeQuery() a solo lowercase → trim → split → filtro token vuoti → join**

## What Happened

Task T01 completato: rimossa la costante STOPWORDS (~90 parole inglesi/italiane) da src/query-cache.js, semplificata la funzione normalizeQuery() con filtro solo su lunghezza token, aggiornato JSDoc e console.log. Verifica: normalizeQuery('the quick brown fox over the lazy dog') restituisce tutti i token preservati.

## Verification

normalizeQuery() funziona senza stopwords; file si carica senza errori; STOPWORDS rimosso completamente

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
