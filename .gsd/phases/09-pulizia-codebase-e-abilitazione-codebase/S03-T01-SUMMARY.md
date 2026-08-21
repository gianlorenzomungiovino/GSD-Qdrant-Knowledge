---
id: T01
parent: S03
milestone: M009
key_files:
  - src/re-ranking.js
key_decisions:
  - Rimosso completamente il filtro stopwords lasciando solo il filtro per lunghezza del token (>=2), come richiesto dalla roadmap
duration: 
verification_result: passed
completed_at: 2026-06-05T09:54:01.992Z
blocker_discovered: false
---

# T01: Rimosso filterStopwords e costanti STOPWORDS da re-ranking.js, extractTokens usa solo filtro length >= 2

**Rimosso filterStopwords e costanti STOPWORDS da re-ranking.js, extractTokens usa solo filtro length >= 2**

## What Happened

Eliminato il filtro stopwords da re-ranking.js come richiesto dalla roadmap M009/S03. Le modifiche:

1. Rimossi i 3 costanti STOPWORDS_EN, STOPWORDS_IT, STOPWORDS (righe 10-35)
2. Rimossa la funzione filterStopwords con il suo JSDoc (righe 42-44)
3. extractTokens() ora restituisce tutti i token con length >= 2, senza filtrare stopwords

Verifica: node --check passa, extractTokens('Hello World test') restituisce ["hello","world","test"], filterStopwords non esiste più nel modulo esportato.

## Verification

Syntax check (node --check) passa. extractTokens restituisce più token senza stopwords. filterStopwords non è più esportato. Modulo si carica senza errori.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node --check src/re-ranking.js` | 0 | ✅ pass | 320ms |
| 2 | `node -e "const r = require('./src/re-ranking.js'); console.log(r.extractTokens('Hello World test'));"` | 0 | ✅ pass | 280ms |
| 3 | `node -e "const r = require('./src/re-ranking.js'); console.log('filterStopwords:', typeof r.filterStopwords);"` | 0 | ✅ pass | 250ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/re-ranking.js`
