---
id: T01
parent: S07
milestone: M009
key_files:
  - src/knowledge-instructions.js
key_decisions:
  - Nessuna decisione architetturale — modifica solo contenuto testuale nel template SECTION_CONTENT
duration: 
verification_result: passed
completed_at: 2026-06-05T11:05:59.979Z
blocker_discovered: false
---

# T01: Aggiunta sezione Example con tabella di 4 esempi concreti di trasformazione domanda→keywords

**Aggiunta sezione Example con tabella di 4 esempi concreti di trasformazione domanda→keywords**

## What Happened

Ho aggiunto una nuova sottosezione `### Example` nel SECTION_CONTENT di `src/knowledge-instructions.js`, posizionata dopo la regola 4 di Query tips e prima della sezione Notes. La tabella contiene 4 esempi di trasformazione da domanda in linguaggio naturale a keywords ottimizzate per auto_retrieve:

1. JWT authentication in GSD MCP servers — mostra come estrarre termini tecnici specifici
2. Middleware patterns for error handling — esempio su pattern di design
3. Italian query (multilingual) — dimostra che bge-m3 funziona in lingue diverse
4. GSD slice planning best practices — esempio sul dominio del progetto stesso

Gli esempi coprono casi d'uso reali del progetto GSD-Qdrant-Knowledge e mostrano la trasformazione pratica delle 4 regole astratte di Query tips.

## Verification

Verificato con grep che la stringa "### Example" è presente nel file src/knowledge-instructions.js. Lettura manuale della sezione conferma la tabella con 4 esempi e formato markdown coerente.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `grep -n "### Example" src/knowledge-instructions.js` | 0 | ✅ pass | 12ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/knowledge-instructions.js`
