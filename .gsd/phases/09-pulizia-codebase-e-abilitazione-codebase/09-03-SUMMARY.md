---
id: S03
parent: M009
milestone: M009
provides:
  - (none)
requires:
  []
affects:
  []
key_files:
  - src/re-ranking.js
  - src/intent-detector.js
key_decisions: []
patterns_established:
  - (none)
observability_surfaces:
  - none
drill_down_paths:
  []
duration: ""
verification_result: passed
completed_at: 2026-06-05T10:00:29.629Z
blocker_discovered: false
---

# S03: Pulisci dipendenze stopwords

**Rimosso il filtro stopwords da extractTokens() e extractKeywords(), lasciando solo il filtro per lunghezza del token**

## What Happened

Completati i due task di pulizia stopwords:

**T01 — re-ranking.js:** Rimossi i 3 costanti STOPWORDS_EN, STOPWORDS_IT, STOPWORDS e la funzione filterStopwords. extractTokens() ora filtra solo per token.length >= 2. Tutti gli exports preservati (10 exports totali).

**T02 — intent-detector.js:** Rimossi i 3 costanti STOPWORDS_EN, STOPWORDS_IT, STOPWORDS e la funzione filterStopwords. extractKeywords() ora filtra solo per token.length >= 2 && token.length <= 40. Pulite anche variabili morte (normalized, normalizedTokens). Tutti gli exports preservati (8 exports totali).

Verifica completa: entrambi i moduli si caricano senza errori, le funzioni restituiscono token corretti senza stopwords, nessun riferimento a filterStopwords/STOPWORDS rimane nella codebase.

## Verification

Entrambi i moduli si caricano correttamente. extractTokens("Hello World the test") restituisce ["hello","world","the","test"] — nessun stopword filtrato. extractKeywords("a b c test") restituisce "test" — solo token >= 2. extractKeywords("x{41} hello") restituisce "hello" — token >40 filtrato. filterStopwords è undefined in entrambi i moduli. grep su src/ non trova riferimenti a filterStopwords o STOPWORDS. Tutti gli exports originali preservati.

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
