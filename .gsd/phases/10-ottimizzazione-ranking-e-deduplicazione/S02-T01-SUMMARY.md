---
id: T01
parent: S02
milestone: M010
key_files:
  - src/gsd-qdrant-mcp/index.js
key_decisions:
  - Il solo riferimento a 0.12 per crossProjectBoost era sulla riga 304; l'altro 0.12 nel file (riga 197) è un cap per lexicalBoost e non è stato modificato.
duration: 
verification_result: passed
completed_at: 2026-06-05T14:56:42.676Z
blocker_discovered: false
---

# T01: Aggiornato crossProjectBoost da 0.12 a 0.06 in src/gsd-qdrant-mcp/index.js

**Aggiornato crossProjectBoost da 0.12 a 0.06 in src/gsd-qdrant-mcp/index.js**

## What Happened

Letto index.js riga 304 e identificato il valore hardcoded 0.12 per crossProjectBoost. Verificato che l'unico altro riferimento a 0.12 nel file (riga 197) riguarda lexicalBoost e non è correlato. Modificato il valore da 0.12 a 0.06 sulla riga 304. Verificato con grep che la riga 304 ora contiene 0.06 e che non ci sono altri riferimenti a crossProjectBoost con 0.12.

L'impatto sul punteggio: il crossProjectBoost contribuisce ora per ~16% del peso non-similarity (0.06/0.38) invece del ~27% precedente (0.12/0.44), riducendo significativamente la capacità dei risultati irrilevanti da altri progetti di outrankare risultati pertinenti.

## Verification

Modifica verificata con grep: riga 304 contiene crossProjectBoost con valore 0.06, nessun altro riferimento a 0.12 per crossProjectBoost nel file.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `grep -n "0.06" src/gsd-qdrant-mcp/index.js` | 0 | ✅ pass | 45ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/gsd-qdrant-mcp/index.js`
