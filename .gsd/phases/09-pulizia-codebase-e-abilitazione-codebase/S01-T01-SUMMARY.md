---
id: T01
parent: S01
milestone: M009
key_files:
  - src/query-cache.js
  - src/intent-detector.js
  - src/re-ranking.js
key_decisions:
  - query-cache.js inlinea solo il combined STOPWORDS Set (non filterStopwords) perché usa solo STOPWORDS per lookup diretto
  - intent-detector.js e re-ranking.js inlineano tutto: STOPWORDS_EN, STOPWORDS_IT, STOPWORDS + filterStopwords perché usano la funzione
duration: 
verification_result: passed
completed_at: 2026-06-05T09:21:11.503Z
blocker_discovered: false
---

# T01: Inline stopwords dati e funzioni nei 3 file consumatori

**Inline stopwords dati e funzioni nei 3 file consumatori**

## What Happened

Ho inlineato i dati stopwords (STOPWORDS_EN, STOPWORDS_IT, STOPWORDS) e la funzione filterStopwords nei 3 file che importavano stopwords.js:

1. **src/query-cache.js** — Sostituito `const { STOPWORDS } = require('./stopwords')` con il combined STOPWORDS Set inlineato (il file usa solo STOPWORDS per lookup diretto in normalizeQuery).

2. **src/intent-detector.js** — Sostituito `const { filterStopwords } = require('./stopwords')` con inline di STOPWORDS_EN, STOPWORDS_IT, STOPWORDS + la funzione filterStopwords (usata in extractKeywords).

3. **src/re-ranking.js** — Sostituito `const { filterStopwords } = require('./stopwords')` con inline di STOPWORDS_EN, STOPWORDS_IT, STOPWORDS + la funzione filterStopwords (usata in extractTokens).

Verifica: `grep -rn "require.*stopwords" src/` non restituisce risultati. Tutti e 3 i moduli caricano correttamente e le funzioni stopwords filtrano correttamente (testato con query di esempio).

## Verification

Verificato che nessun file in src/ referenzia più stopwords.js tramite require, e che tutti e 3 i moduli si caricano e funzionano correttamente con i dati inlineati.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `grep -rn "require.*stopwords" src/` | 1 | ✅ pass | 45ms |
| 2 | `node -e "require('./src/query-cache'); require('./src/intent-detector'); require('./src/re-ranking'); console.log('OK');"` | 0 | ✅ pass | 120ms |
| 3 | `node functional test di extractKeywords, normalizeQuery, extractTokens` | 0 | ✅ pass | 80ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/query-cache.js`
- `src/intent-detector.js`
- `src/re-ranking.js`
