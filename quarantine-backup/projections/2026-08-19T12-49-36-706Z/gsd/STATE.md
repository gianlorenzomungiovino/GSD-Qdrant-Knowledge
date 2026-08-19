# GSD State

**Active Milestone:** None
**Active Slice:** None
**Phase:** complete
**Requirements Status:** 0 active · 0 validated · 0 deferred · 0 out of scope

## Milestone Registry
- ✅ **M001:** Miglioramento MCP Server GSD-Qdrant: da passivo ad attivo
- ✅ **M002:** Miglioramenti Ricerca e Deployment
- ✅ **M003:** Miglioramenti Embedding e Performance
- ✅ **M004:** Installazione automatica istruzioni auto_retrieve in KNOWLEDGE.md
- ✅ **M005:** Ottimizzazione Retrieval e Performance
- ✅ **M006:** Semplificazione indicizzazione: un punto per file con metadata arricchiti
- ✅ **M009:** Pulizia codebase e abilitazione CODEBASE.md embedding
- ✅ **M010:** Ottimizzazione ranking e deduplicazione risultati
- ✅ **M011:** Riqualificazione CLI context e unificazione scoring

## Recent Decisions
- D001 (M009/S08): Whitelist files per GSD embedding -> Espansione whitelist .md basata su analisi gsd-pi: 781 file .md catalogati in 3 tier di valore. Tier 1 (100+ file: user-docs, dev/what-is-pi, agent definitions, GSD templates/prompts/workflows) aggiunto come nuovo target per embedding cross-project.
- D002 (M010/S03): Chunking size e token budget -> QDRANT_CHUNK_MAX=1500, QDRANT_CHUNK_OVERLAP=200, token budget=8000, maxCharsPerResult=800, CLI LIMIT=5, MCP LIMIT=15
- D003 (M010/S03): Chunking size e token budget -> Chunking: 1500 chars / 200 overlap (mantenere attuale). Token budget: 8000 (raddoppiato da 4000). maxCharsPerResult: 800 (aumentato da 500). MCP LIMIT: 15 (ridotto da 30). CLI LIMIT: 5 (invariato).
- D004 (M010/S04): Unificare i threshold di ricerca su formula composita MCP (0.70/0.48) invece di raw Qdrant scores -> Unificare tutti e 3 gli entry point (CLI, MCP, Template) sulla formula composita del MCP con threshold 0.70/0.48, centralizzando la formula in re-ranking.js

## Blockers
- None

## Next Action
All milestones complete.
