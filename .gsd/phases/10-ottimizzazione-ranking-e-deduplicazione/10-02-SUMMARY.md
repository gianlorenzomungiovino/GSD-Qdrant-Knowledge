---
id: S02
parent: M010
milestone: M010
provides:
  - (none)
requires:
  []
affects:
  []
key_files:
  - src/gsd-qdrant-mcp/index.js
  - tests/test-cross-project-boost.js
key_decisions:
  - Struttura dati flat (hit.score) invece di hit.payload.score — coerente con il codice reale in index.js
  - node:test standard invece di vitest — coerente con i test esistenti nel progetto
  - Gap similarity 0.04 (0.70 vs 0.74) per flip test — basato su calcolo reale: 0.04 × 0.6 = 0.024 > 0.02 boost difference
patterns_established:
  - (none)
observability_surfaces:
  - none
drill_down_paths:
  []
duration: ""
verification_result: passed
completed_at: 2026-06-05T15:11:40.504Z
blocker_discovered: false
---

# S02: Ridurre crossProjectBoost da 0.12 a 0.06

**Modificato crossProjectBoost da 0.12 a 0.06 e creato test unitario con 6 casi di verifica**

## What Happened

Slice S02 completata con 2 task:

T01: Modificato src/gsd-qdrant-mcp/index.js riga 304 — crossProjectBoost da 0.12 a 0.06. Verificato con grep che non ci sono altri riferimenti a 0.12 per crossProjectBoost nel file.

T02: Creato tests/test-cross-project-boost.js con 6 test unitari node:test che verificano:
- Il valore 0.06 è applicato correttamente
- Risultati same-project con alta similarità outrankano cross-project con bassa similarità
- crossProjectBoost 0.06 non permette a cross-project irrilevanti di outrankare
- Diversità mantenuta (cross-project con similarità molto alta può ancora vincere)
- Flip del ranking old(0.12) vs new(0.06) per caso borderline
- crossProjectBoost è 0 per hit same-project

Tutti i 6 test passano. I 14 test esistenti (deduplicazione) continuano a passare.

Impatto sul punteggio: crossProjectBoost contribuisce ora per ~16% del peso non-similarity (0.06/0.38) invece del ~27% precedente (0.12/0.44).

## Verification

Modifica verificata con grep (riga 304 contiene 0.06). 6/6 test unitari passano. 14/14 test esistenti passano senza regressioni. Il confronto old(0.12) vs new(0.06) conferma il flip del ranking per casi borderline.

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

Nessuna.

## Known Limitations

La verifica UAT qualitativa richiede esecuzione con query reali e dati reali — i test unitari usano dati mock.

## Follow-ups

S03 (chunking) e S04 (thresholds) come da roadmap milestone.

## Files Created/Modified

None.
