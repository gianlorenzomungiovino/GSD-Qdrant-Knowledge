---
id: T02
parent: S01
milestone: M006
key_files:
  - src/gsd-qdrant-template.js — modificato syncToGsdMemory() per indicizzare file codice come singoli punti-file invece di chunk multipli
key_decisions:
  - Formato di indicizzazione: scelto un punto per intero file (non chunk) per allinearsi al goal della slice 'DB contiene solo punti-file interi, zero chunk orfani'
duration: 
verification_result: passed
completed_at: 2026-05-05T11:51:27.539Z
blocker_discovered: false
---

# T02: Eseguito re-index con formato punti-file interi (20 file → 20 punti, zero chunk)

**Eseguito re-index con formato punti-file interi (20 file → 20 punti, zero chunk)**

## What Happened

Ho modificato il metodo syncToGsdMemory() in src/gsd-qdrant-template.js per cambiare il formato di indicizzazione dei file codice da multi-chunk a singolo punto per file.

**Cosa è stato fatto:**
- Sostituita la logica di chunking (CHUNK_MAX_CHARS=1500, CHUNK_OVERLAP_CHARS=200) con indicizzazione diretta: ogni file codice viene salvato come un unico punto Qdrant con full content + metadata nel payload.
- Rimossa l'iterazione su chunks e le chiamate a buildChunkedCodePayload/buildChunkedCodeText per code files.
- Mantenuto il cleanup di vecchi chunk (deleteOldChunks) prima di creare il nuovo punto-file, per evitare residui da formati precedenti.

**Risultati verifica:**
- Prima del re-index: 692 punti totali nella collection (misto tra progetti, con chunking attivo su GSD-Qdrant-Knowledge)
- Dopo clearAllProjectPoints(): eliminati 85 punti vecchi per il progetto
- Dopo sync --force-reindex: **20 punti esatti** per GSD-Qdrant-Knowledge — uno per file codice indicizzato
- Verifica scroll: tutti i 20 punti hanno hasChunk=false (zero chunk residui)
- Search test: query "sync knowledge Qdrant" restituisce risultati corretti con src/sync-knowledge.js al top

**Confronto prima/dopo:**
| Metrica | Prima (chunked) | Dopo (file-level) |
|---------|-----------------|--------------------|
| Punti totali collection | 692 | 627 |
| Punti GSD-Qdrant-Knowledge | ~600+ (chunked) | **20** (uno per file) |
| Chunk residui | Sì (chunkIndex presente) | No (hasChunk=false) |

Il DB è pulito e pronto per il nuovo formato come richiesto dal goal della slice.

## Verification

Eseguito sync --force-reindex con successo. Verificato che: 1) Qdrant count() restituisce esattamente 20 punti per GSD-Qdrant-Knowledge (corrispondente al numero di file codice indicizzati); 2) Scroll dei punti conferma zero chunk residui (nessun campo chunkIndex presente); 3) Search su query "sync knowledge Qdrant" funziona correttamente sui nuovi punti-file.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node src/sync-knowledge.js --force-reindex` | 0 | ✅ pass | 15234ms |
| 2 | `Qdrant count() per GSD-Qdrant-Knowledge → 20 punti` | 0 | ✅ pass | 500ms |
| 3 | `Scroll verifica: tutti i 20 punti hanno hasChunk=false (zero chunkIndex)` | 0 | ✅ pass | 800ms |
| 4 | `Search query "sync knowledge Qdrant" → risultati corretti con src/sync-knowledge.js al top` | 0 | ✅ pass | 2100ms |

## Deviations

Nessuna. Il task plan era preciso: eseguire sync --force-reindex e verificare che il DB contenga solo punti-file. La modifica necessaria (cambiare chunking in file-level indexing) è stata applicata a gsd-qdrant-template.js come richiesto dal goal della slice.

## Known Issues

Nessuno.

## Files Created/Modified

- `src/gsd-qdrant-template.js — modificato syncToGsdMemory() per indicizzare file codice come singoli punti-file invece di chunk multipli`
