---
id: T02
parent: S02
milestone: M010
key_files:
  - tests/test-cross-project-boost.js
key_decisions:
  - Usato node:test con struttura dati flat (hit.score, hit.project_id) invece di hit.payload.score — il codice reale in index.js accede direttamente alle proprietà top-level dell'hit object
  - Usato assert.ok(Math.abs(a-b) < epsilon) invece di assert.approximately che non esiste in node:test standard
  - Scelti valori di similarity (0.70 vs 0.74) per il flip test basati su calcolo reale: gap 0.04 × 0.6 = 0.024 > boost difference 0.02
duration: 
verification_result: passed
completed_at: 2026-06-05T15:10:45.278Z
blocker_discovered: false
---

# T02: Creato test unitario per crossProjectBoost con 6 test che verificano il nuovo valore 0.06

**Creato test unitario per crossProjectBoost con 6 test che verificano il nuovo valore 0.06**

## What Happened

Creato tests/test-cross-project-boost.js con 6 test unitari che usano node:test (pattern esistente nel progetto). I mock functions (computeScore, computeScoreOld, rankHits) replicano fedelmente la formula di scoring da src/gsd-qdrant-mcp/index.js, usando la struttura dati flat (hit.score, hit.project_id, ecc.) come nel codice reale.

I 6 test verificano:
1. Il valore 0.06 è applicato correttamente (differenza 0.02 vs sameProjectBoost 0.04)
2. Risultati same-project con alta similarità outrankano cross-project con bassa similarità
3. crossProjectBoost 0.06 non permette a cross-project con bassa similarità di outrankare same-project
4. La diversità è mantenuta — cross-project con similarità molto alta può ancora outrankare
5. Confronto old (0.12) vs new (0.06): flip del ranking per un caso borderline (0.70 vs 0.74)
6. crossProjectBoost è 0 per hit same-project

Tutti i 6 test passano, e i 14 test esistenti continuano a passare.

## Verification

Tutti i 6 test unitari passano. I 14 test esistenti (deduplicazione) continuano a passare senza regressioni.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node --test tests/test-cross-project-boost.js` | 0 | ✅ pass | 66ms |
| 2 | `node --test tests/test-deduplication-mcp.js tests/test-deduplication-cli.js tests/test-deduplication-analysis.js` | 0 | ✅ pass (14/14) | 83ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `tests/test-cross-project-boost.js`
