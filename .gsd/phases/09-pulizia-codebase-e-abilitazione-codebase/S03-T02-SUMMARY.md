---
id: T02
parent: S03
milestone: M009
key_files:
  - src/intent-detector.js
key_decisions:
  - Rimosso completamente il filtro stopwords lasciando solo il filtro per lunghezza del token (2-40), come richiesto dalla roadmap
duration: 
verification_result: passed
completed_at: 2026-06-05T09:57:43.410Z
blocker_discovered: false
---

# T02: Rimosso filterStopwords e costanti STOPWORDS da intent-detector.js, extractKeywords usa solo filtro length 2-40

**Rimosso filterStopwords e costanti STOPWORDS da intent-detector.js, extractKeywords usa solo filtro length 2-40**

## What Happened

Completato T02: rimosso completamente il filtro stopwords da intent-detector.js.

Cosa fatto:
1. Eliminate le 3 costanti STOPWORDS_EN, STOPWORDS_IT, STOPWORDS (righe originali 10-35)
2. Eliminata la funzione filterStopwords (righe originali 41-44)
3. In extractKeywords, sostituito il filtro con stopwords con un semplice controllo token.length >= 2 && token.length <= 40
4. Aggiornato il commento JSDoc di extractKeywords per riflettere il nuovo comportamento
5. Pulito variabili morte: normalized e normalizedTokens non erano più usati

Verifica:
- node --check: SYNTAX OK
- extractKeywords('Hello World test') → 'hello world test' (3 token, tutti >= 2)
- extractKeywords('a b c test') → 'test' (solo token >= 2)
- extractKeywords('x'.repeat(41) + ' hello') → 'hello' (token >40 filtrato)
- extractKeywords('the quick brown fox') → 'the quick brown fox' (nessuno stopwords filtrato)
- grep filterStopwords/STOPWORDS: nessun match (completamente rimosso)
- Tutti gli exports originali preservati

## Verification

Sintassi valida, modulo si carica, extractKeywords filtra solo per lunghezza (2-40), filterStopwords e STOPWORDS completamente rimossi, tutti gli exports preservati

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node --check src/intent-detector.js` | 0 | ✅ pass | 200ms |
| 2 | `node -e "const i = require('./src/intent-detector.js'); console.log(i.extractKeywords('Hello World test'));"` | 0 | ✅ pass | 300ms |
| 3 | `grep -n 'filterStopwords\|STOPWORDS' src/intent-detector.js; echo $?` | 1 | ✅ pass | 100ms |

## Deviations

None

## Known Issues

None

## Files Created/Modified

- `src/intent-detector.js`
