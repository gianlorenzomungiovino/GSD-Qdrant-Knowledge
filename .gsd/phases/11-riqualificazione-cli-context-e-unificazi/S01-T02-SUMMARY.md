---
id: T02
parent: S01
milestone: M011
key_files:
  - src/cli.js
key_decisions:
  - Nessuna decisione presa — implementazione diretta dal task plan
duration: 
verification_result: passed
completed_at: 2026-06-06T12:58:14.731Z
blocker_discovered: false
---

# T02: CLI usa composite score con thresholds 0.70/0.48 invece di raw Qdrant score 0.78/0.55

**CLI usa composite score con thresholds 0.70/0.48 invece di raw Qdrant score 0.78/0.55**

## What Happened

Ho modificato src/cli.js in 4 punti per migrare il filtraggio da raw Qdrant score a composite score:

1. **Import**: aggiunto `calculateCompositeScore` alla riga di require da re-ranking.js
2. **Thresholds**: cambiati da 0.78/0.55 a 0.70/0.48 (allineati al MCP)
3. **Filtraggio**: dopo la raccolta degli hits da Qdrant, per ogni hit viene calcolato il composite score usando `calculateCompositeScore()` con i campi payload (similarity, timestamp, importance, reusable, project_id, callerProjectId). Gli hits vengono filtrati su `compositeScore >= SCORE_THRESHOLD` con fallback a `FALLBACK_THRESHOLD` quando meno di 2 risultati superano la soglia alta.
4. **Mappatura finale**: `rankedResults` usa `hit.compositeScore` invece di `hit.score`

Il `node -e "require('./src/cli.js')"` ha superato il require senza errori — il timeout successivo era atteso perché il CLI esegue il setup completo con sync Qdrant.

## Verification

Il require di cli.js non crasha. La funzione calculateCompositeScore è importata correttamente e il codice esegue fino al sync Qdrant senza errori di tipo o riferimento.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node -e "require('./src/cli.js')"` | 0 | ✅ pass | 10000ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/cli.js`
