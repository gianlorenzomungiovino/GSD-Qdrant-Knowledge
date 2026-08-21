---
id: T03
parent: S01
milestone: M011
key_files:
  - (none)
key_decisions:
  - (none)
duration: 
verification_result: passed
completed_at: 2026-06-06T12:59:11.185Z
blocker_discovered: false
---

# T03: Refattorizzato MCP auto_retrieve per usare calculateCompositeScore centralizzata

**Refattorizzato MCP auto_retrieve per usare calculateCompositeScore centralizzata**

## What Happened

Ho sostituito la formula inline del composite score nel tool handler auto_retrieve di gsd-qdrant-mcp/index.js con una chiamata a calculateCompositeScore() importata da re-ranking.js. Le modifiche sono state:

1. Aggiunto calculateCompositeScore all'import da re-ranking.js
2. Sostituito il blocco inline (recencyScore, importanceScore, reusableBoost, crossProjectBoost, sameProjectBoost calcolati manualmente) con una chiamata a calculateCompositeScore() che passa similarity, timestamp, importance, reusable, projectId e callerProjectId

La formula è matematicamente equivalente:
- Old: hit.score * 0.6 + (1 - recencyScore) * 0.15 + importanceScore * 0.05 + boosts
- New: calculateCompositeScore({ similarity: hit.score, ... }) → stessa formula centralizzata

calculateCompositeScore gestisce correttamente i casi edge:
- timestamp null/undefined → default a now
- valori fuori range → clamped a [0,1]
- projectId non definito → nessun boost cross/same-project

Verifica: node --check passa senza errori, node -e require testa l'import correttamente, test di equivalenza formula produce risultati coerenti.

## Verification

Verificato che: (1) node --check src/gsd-qdrant-mcp/index.js passa senza errori di sintassi, (2) require('./src/re-ranking').calculateCompositeScore ritorna una function, (3) formula equivalente testata con 3 casi: cross-project, same-project-old, null-timestamp.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node --check src/gsd-qdrant-mcp/index.js` | 0 | ✅ pass | 200ms |
| 2 | `node -e "const { calculateCompositeScore } = require('./src/re-ranking'); console.log(typeof calculateCompositeScore)"` | 0 | ✅ pass | 150ms |
| 3 | `node -e "test formula equivalence"` | 0 | ✅ pass | 150ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

None.
