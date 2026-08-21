---
id: S01
parent: M009
milestone: M009
provides:
  - (none)
requires:
  []
affects:
  []
key_files:
  - src/stopwords.js (eliminato)
  - package.json (aggiornato)
  - src/query-cache.js (inlineato)
  - src/intent-detector.js (inlineato)
  - src/re-ranking.js (inlineato)
key_decisions:
  - query-cache.js inlinea solo STOPWORDS combined Set (non filterStopwords) — usa solo lookup diretto
  - intent-detector.js e re-ranking.js inlineano tutto: STOPWORDS_EN, STOPWORDS_IT, STOPWORDS + filterStopwords — usano la funzione
patterns_established:
  - (none)
observability_surfaces:
  - none
drill_down_paths:
  []
duration: ""
verification_result: passed
completed_at: 2026-06-05T09:23:19.207Z
blocker_discovered: false
---

# S01: Elimina stopwords.js

**Stopwords inlineati nei 3 consumatori e file stopwords.js eliminato**

## What Happened

Slice S01 completata con 2 task:
- T01: Inlineamento dei dati stopwords (STOPWORDS_EN, STOPWORDS_IT, STOPWORDS) e della funzione filterStopwords nei 3 file consumatori (query-cache.js, intent-detector.js, re-ranking.js). query-cache.js ha inlineato solo STOPWORDS combined Set poiché usa solo lookup diretto; gli altri 2 hanno inlineato tutto.
- T02: Eliminazione di src/stopwords.js e rimozione del riferimento da package.json files array.

Verifica: tutti e 3 i consumatori si caricano correttamente, npm test passa (nessun test file — comportamento preesistente), grep non trova più stopwords.js in package.json.

## Verification

stopwords.js eliminato, package.json pulito, tutti i consumatori caricano senza errori, npm test passa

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
