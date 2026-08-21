---
id: T02
parent: S04
milestone: M010
key_files:
  - tests/test-thresholds.js
key_decisions:
  - Usato node:assert con ok() per confronti floating point invece di strictEqual per evitare problemi di precisione
  - Formula composita MCP calcolata correttamente: raw*0.6 + (1-recency)*0.15 + (importance/5)*0.05 + boosts
  - Query e symbol nei test devono essere completamente non correlati per evitare substring match accidentali
duration: 
verification_result: passed
completed_at: 2026-06-05T16:09:59.508Z
blocker_discovered: false
---

# T02: Creati 30 test unitari (5 suite) su thresholds di ricerca — static analysis, fallback logic, scoring formula, edge cases, gap analysis — tutti passati

**Creati 30 test unitari (5 suite) su thresholds di ricerca — static analysis, fallback logic, scoring formula, edge cases, gap analysis — tutti passati**

## What Happened

Creato tests/test-thresholds.js con 30 test in 5 suite, verificando:

1. **Thresholds hardcoded — static analysis (4 test):** Verifica tramite analisi statica dei sorgenti che CLI abbia SCORE_THRESHOLD=0.78/FALLBACK_THRESHOLD=0.55, MCP abbia 0.70/0.48, Template abbia default 0.60 senza fallback, e CLI/MCP abbiano valori diversi.

2. **Fallback activation logic (6 test):** Simula la logica filter+fallback presente in cli.js e mcp/index.js. Verifica che il fallback si attivi quando < 2 risultati sopra primary, non si attivi quando >= 2, e gestisca correttamente edge cases (zero risultati, tutti sotto fallback).

3. **Scoring formula con thresholds (6 test):** Verifica applySymbolBoost (symbolMultiplier 1.5), calculateLexicalSignal (sourceBoost 0.2), e la formula composita MCP con best/worst case: raw 0.65 → 0.730 (best) / 0.400 (worst), raw 0.75 → 0.710 (best con crossProject).

4. **Edge cases (9 test):** applyRecencyBoost con lastModified vecchio/nuovo, applySymbolBoost con query vuota/null/vuoti, max boost combinato (recency + path match + symbol ×1.5).

5. **Threshold gap analysis (5 test):** Verifica gap CLI (0.23), MCP (0.22), consistenza tra i due, assenza di fallback in template, e che il max boost formula MCP (0.38) > gap primary/fallback.

Tutti i test sono mock/static analysis — nessun Qdrant o rete richiesto.

## Verification

Eseguito node --test tests/test-thresholds.js: 30 test, 0 fallimenti, 87ms. Tutte le 5 suite passano: static analysis, fallback logic, scoring formula, edge cases, gap analysis.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node --test tests/test-thresholds.js` | 0 | ✅ pass | 88ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `tests/test-thresholds.js`
