---
id: T01
parent: S04
milestone: M009
key_files:
  - src/query-cache.js
key_decisions:
  - Rimossa completamente la costante STOPWORDS invece di renderla configurabile — il progetto vuole solo un filtro per lunghezza token
duration: 
verification_result: passed
completed_at: 2026-06-05T10:10:46.690Z
blocker_discovered: false
---

# T01: Semplificato normalizeQuery() rimuovendo costante STOPWORDS e filtro stopwords, lasciando solo lowercase → trim → split → filtro token vuoti → join

**Semplificato normalizeQuery() rimuovendo costante STOPWORDS e filtro stopwords, lasciando solo lowercase → trim → split → filtro token vuoti → join**

## What Happened

Ho eseguito 4 modifiche a src/query-cache.js:
1. Rimossa la costante STOPWORDS (Set di ~90 parole inglesi e italiane)
2. Sostituito `tokens.filter(t => t.length > 0 && !STOPWORDS.has(t))` con `tokens.filter(t => t.length > 0)`
3. Aggiornato il JSDoc comment per riflettere i nuovi step (senza stopwords)
4. Aggiunto commento inline al console.log per chiarezza

Verifica: normalizeQuery('the quick brown fox over the lazy dog') restituisce 'the quick brown fox over the lazy dog' — nessuna stopword filtrata. STOPWORDS non esiste più nel file (grep conferma 0 occorrenze).

## Verification

normalizeQuery('the quick brown fox over the lazy dog') restituisce 'the quick brown fox over the lazy dog' (nessuna stopword filtrata); query-cache.js si carica senza errori; STOPWORDS non esiste più nel file

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node -e "const {normalizeQuery} = require('./src/query-cache.js'); console.log(normalizeQuery('the quick brown fox over the lazy dog'))"` | 0 | ✅ pass | 45ms |
| 2 | `grep -c STOPWORDS src/query-cache.js` | 1 | ✅ pass | 10ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/query-cache.js`
