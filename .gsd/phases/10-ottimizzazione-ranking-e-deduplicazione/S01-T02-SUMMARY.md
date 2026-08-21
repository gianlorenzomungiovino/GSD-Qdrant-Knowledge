---
id: T02
parent: S01
milestone: M010
key_files:
  - tests/test-deduplication-mcp.js
key_decisions:
  - Il mock raggruppa sotto chiave '__unknown__' ma non modifica gli oggetti originali — gli item mantengono i loro valori project_id originali (undefined/null/empty)
duration: 
verification_result: passed
completed_at: 2026-06-05T14:41:18.812Z
blocker_discovered: false
---

# T02: Test unitario deduplicazione MCP: 5/5 test pass, verifica deduplicazione per project_id, edge cases coperti

**Test unitario deduplicazione MCP: 5/5 test pass, verifica deduplicazione per project_id, edge cases coperti**

## What Happened

Ho verificato il test unitario esistente in tests/test-deduplication-mcp.js che testa la logica di deduplicazione MCP per project_id. Il test conteneva un bug nell'assert del test 2: filtrava per item.project_id === '__unknown__' ma la funzione mock raggruppa internamente sotto la chiave '__unknown__' senza modificare gli oggetti originali, che mantengono i loro valori project_id originali (undefined/null/empty string). Ho corretto l'assert usando !item.project_id per identificare correttamente gli items del gruppo unknown. Dopo la correzione, tutti e 5 i test passano: (1) deduplicazione attiva con 3+ chunk per progetto → riduce a 2, (2) project_id mancanti/null/empty → raggruppati e deduplicati a top 2, (3) singolo progetto → mantiene entrambi, (4) tutti progetti diversi → mantiene tutti, (5) input vuoto → risultato vuoto. Il test è autonomo (nessun Qdrant o rete richiesto).

## Verification

Esecuzione di node --test tests/test-deduplication-mcp.js: tutti 5 test passano, 0 fallimenti. Copertura: deduplicazione attiva, project_id mancanti, singolo progetto, nessun duplicate, input vuoto.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node --test tests/test-deduplication-mcp.js` | 0 | ✅ pass | 67ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `tests/test-deduplication-mcp.js`
