---
id: T01
parent: S02
milestone: M005
key_files:
  - src/gsd-qdrant-template.js — default embedding model → codebert-base, dimensions → 768
  - src/cli.js — VECTOR_NAME defaults → codebert-768 (2 occorrenze)
  - src/gsd-qdrant-mcp/index.js — VECTOR_NAME default → codebert-768
  - src/setup-from-templates.js — VECTOR_NAME → codebert-768, EMBEDDING_DIMENSIONS → 768
  - .mcp.json — VECTOR_NAME → codebert-768
  - gsd-qdrant-knowledge/index.js — allineato al template aggiornato
  - gsd-qdrant-knowledge/mcp.json — VECTOR_NAME → codebert-768
key_decisions:
  - Scelto Xenova/codebert-base come modello embedding per codice (già presente in index.js, @xenova/transformers già in package.json)
  - Standardizzato vector name a 'codebert-768' in tutti i file per coerenza
duration: 
verification_result: passed
completed_at: 2026-04-27T15:20:03.510Z
blocker_discovered: false
---

# T01: Sostituire all-MiniLM-L6-v2 con Xenova/codebert-base (768 dim) in index.js, template e tutti i file di configurazione

**Sostituire all-MiniLM-L6-v2 con Xenova/codebert-base (768 dim) in index.js, template e tutti i file di configurazione**

## What Happened

Analisi del codicebase: index.js aveva già codebert come default embedding model ma restavano riferimenti a all-MiniLM-L6-v2 in altri file.

Modifiche effettuate:
1. src/gsd-qdrant-template.js — aggiornato vectorName da 'fast-all-minilm-l6-v2' a 'codebert-768', embeddingDimensions da 1024 a 768, embeddingModel da 'sentence-transformers/all-MiniLM-L6-v2' a 'Xenova/codebert-base'. Questo file è il template usato dal CLI per generare gsd-qdrant-knowledge/index.js nei progetti bootstrap.
2. src/cli.js — aggiornate 2 occorrenze di VECTOR_NAME default da 'fast-all-minilm-l6-v2' a 'codebert-768' (ensureToolMcpConfig e ensureRootMcpRegistration).
3. src/gsd-qdrant-mcp/index.js — aggiornato VECTOR_NAME default a 'codebert-768'.
4. src/setup-from-templates.js — aggiornato VECTOR_NAME a 'codebert-768' e EMBEDDING_DIMENSIONS da 1024 a 768.
5. .mcp.json — aggiornato VECTOR_NAME hardcoded a 'codebert-768'.
6. gsd-qdrant-knowledge/index.js (copia generata dal CLI) — aggiornato vectorName, embeddingDimensions e embeddingModel per coerenza.
7. gsd-qdrant-knowledge/mcp.json — aggiornato VECTOR_NAME a 'codebert-768'.

Verifica: entrambi i moduli (index.js e template) producono embedding 768-dimensionali normalizzati con codebert-base senza errori. Nessun riferimento residuo a all-MiniLM o fast-all-minilm-l6-v2 nei file sorgente (esclusi node_modules).

## Verification

Verificato che: (1) index.js usa vectorName='codebert-768', embeddingDimensions=768, embeddingModel='Xenova/codebert-base'; (2) gsd-qdrant-template.js usa le stesse impostazioni; (3) entrambi producono embedding 768-dimensionali normalizzati su snippet di codice; (4) nessun riferimento residuo a all-MiniLM-L6-v2 o fast-all-minilm-l6-v2 nei file sorgente; (5) @xenova/transformers è già in package.json come dipendenza.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node -e "test codebert embedding"` | 0 | ✅ pass | 3200ms |
| 2 | `grep -rn 'all-MiniLM\|fast-all-minilm' --include='*.js' --include='*.json' . | grep -v node_modules` | 1 | ✅ pass (no matches) | 50ms |
| 3 | `grep -rn '\b384\b' --include='*.js' src/ | head` | 1 | ✅ pass (no matches) | 30ms |

## Deviations

Nessuna. Il task plan era accurato: index.js aveva già codebert come default (probabilmente fatto in una sessione precedente non registrata), quindi il lavoro si è concentrato sulla pulizia dei riferimenti residui negli altri file.

## Known Issues

GSD-QDRANT-SETUP.md contiene ancora riferimenti a all-MiniLM-L6-v2 nella tabella delle variabili d'ambiente (documentazione). Non aggiornato perché è documentazione esterna e non codice runtime.

## Files Created/Modified

- `src/gsd-qdrant-template.js — default embedding model → codebert-base, dimensions → 768`
- `src/cli.js — VECTOR_NAME defaults → codebert-768 (2 occorrenze)`
- `src/gsd-qdrant-mcp/index.js — VECTOR_NAME default → codebert-768`
- `src/setup-from-templates.js — VECTOR_NAME → codebert-768, EMBEDDING_DIMENSIONS → 768`
- `.mcp.json — VECTOR_NAME → codebert-768`
- `gsd-qdrant-knowledge/index.js — allineato al template aggiornato`
- `gsd-qdrant-knowledge/mcp.json — VECTOR_NAME → codebert-768`
