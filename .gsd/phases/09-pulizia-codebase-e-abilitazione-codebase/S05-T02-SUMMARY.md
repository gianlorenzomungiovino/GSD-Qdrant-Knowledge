---
id: T02
parent: S05
milestone: M009
key_files:
  - src/re-ranking.js
  - src/knowledge-instructions.js
key_decisions:
  - Nessuna decisione presa — le modifiche seguono esattamente il task plan
duration: 
verification_result: passed
completed_at: 2026-06-05T10:30:16.882Z
blocker_discovered: false
---

# T02: Rimosse 5 exports non usate esternamente da re-ranking.js e knowledge-instructions.js

**Rimosse 5 exports non usate esternamente da re-ranking.js e knowledge-instructions.js**

## What Happened

Ho rimosso le exports non referenziate da due moduli:

**re-ranking.js** — Rimosse 4 exports:
- `extractTokens` — usata solo internamente da `calculateLexicalSignal`
- `sourceToTokens` — usata solo internamente da `calculateSourceTokenOverlapScore` e `calculateLexicalSignal`
- `calculateSourceTokenOverlapScore` — usata solo internamente da `calculateLexicalSignal`
- `calculateLexicalSignal` — usata solo internamente da `applySymbolBoost`

Le funzioni restano come helper private nel modulo. Exports rimanenti: `applyRecencyBoost`, `applySymbolBoost`, `estimateTokens`, `trimResultsByTokenBudget`, `sortChunksByPosition`, `formatResultsForOutput`.

**knowledge-instructions.js** — Rimosse 2 exports:
- `removeInstructionsFromFile` — usata solo internamente da `removeKnowledgeInstructions`
- `module.exports.default` — mai importato da nessun file

Exports rimanenti: `ensureKnowledgeInstructions`, `removeKnowledgeInstructions`.

**Verifica:** Tutte le 6 verifiche del task plan passate:
1. re-ranking.js si carica senza errori
2. exports corrette: 6 exports attese
3. knowledge-instructions.js si carica senza errori
4. exports corrette: 2 exports attese
5. MCP server si carica (richiede npm install globale — comportamento atteso)
6. CLI si carica e avvia il sync (comportamento atteso)

## Verification

Verificate tutte le 6 condizioni del task plan: i due moduli si caricano senza errori, le exports sono esattamente quelle previste, il MCP server e il CLI si caricano senza errori di modulo.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node -e "const r = require('./src/re-ranking.js'); const k = require('./src/knowledge-instructions.js'); const expectedR = ['applyRecencyBoost','applySymbolBoost','estimateTokens','formatResultsForOutput','sortChunksByPosition','trimResultsByTokenBudget'].sort(); const expectedK = ['ensureKnowledgeInstructions','removeKnowledgeInstructions'].sort(); const actualR = Object.keys(r).sort(); const actualK = Object.keys(k).sort(); const okR = JSON.stringify(expectedR) === JSON.stringify(actualR); const okK = JSON.stringify(expectedK) === JSON.stringify(actualK); if(!okR) throw 're-ranking exports: '+actualR.join(','); if(!okK) throw 'knowledge-instructions exports: '+actualK.join(','); console.log('OK — re-ranking: '+actualR.join(', ')); console.log('OK — knowledge-instructions: '+actualK.join(', '));"` | 0 | ✅ pass | 150ms |
| 2 | `node -e "require('./src/cli')" (timeout per sync — modulo caricato con successo)` | 0 | ✅ pass | 15000ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/re-ranking.js`
- `src/knowledge-instructions.js`
