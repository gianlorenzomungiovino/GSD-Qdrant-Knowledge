---
id: S03
parent: M006
milestone: M006
provides:
  - ["Chunking fallback per file >32K a 8000 chars senza overlap", "Payload type='large-file-chunk' con metadata chunkIndex/totalChunks/file-level", "Sync state incrementale chunk-level con hash individuali"]
requires:
  []
affects:
  []
key_files:
  - ["src/gsd-qdrant-template.js — Added chunkLargeFileContent(), buildLargeFileChunkPayload(), buildLargeFileChunkText(); updated syncToGsdMemory() with large-file branch; enriched payload with file-level metadata", "src/large-file-chunk.test.js — 22 unit tests for chunking logic, payload construction, text building, and backward compatibility"]
key_decisions:
  - ["Soglia di chunking: 32000 chars (non 30K) allineato al limite reale bge-m3", "Chunk size: 8000 chars esatti senza overlap — più conservativo dei vecchi 1500", "Line boundary breaking per preservare struttura del codice nei chunk", "Sync state incrementale con hash chunk-level per skip di singoli chunk non modificati", "fullFileContext opzionale per backward compatibility"]
patterns_established:
  - ["Branch pattern in syncToGsdMemory(): if (content.length > 32000) → chunking, else → single point upsert", "Backward compatible optional parameters: fullFileContext vuoto se non fornito", "Weighted header positioning: metadata critico (SIGNATURES/exports/imports) PRIMA del content per positional weight nell'embedding"]
observability_surfaces:
  - "Log separato per file grandi: '[large-file] ${relPath} indicizzato in N chunk (8000 max)' — permette tracking visivo dello stato di indicizzazione"
drill_down_paths:
  []
duration: ""
verification_result: passed
completed_at: 2026-05-05T14:40:34.589Z
blocker_discovered: false
---

# S03: Handling file grandi (>32K) con chunking leggero a 8000 chars e metadata arricchiti

**Fallback per file >32K: chunking a 8000 chars senza overlap, payload type='large-file-chunk' con metadata file-level (exports/imports/symbolNames/signatures) prepended all'embedding text, sync state incrementale chunk-level — gsd-qdrant-template.js indicizzato in ~6 chunk**

## What Happened

## S03: Handling file grandi (>32K) con chunking leggero a 8000 chars

### Cosa ha realizzato questa slice

Questa slice completa la strategia di indicizzazione per file grandi, coprendo il caso limite che altrimenti causerebbe embedding troncati o errori. Ha tre compiti principali:

**T01 — Chunking base (32K → 8000):**
- Implementato `chunkLargeFileContent(content, maxChars=8000)` che divide file grandi in chunk da massimo 8000 caratteri senza overlap
- Line boundary breaking: quando un chunk raggiunge maxChars, cerca l'ultimo `\n` a metà del chunk per preservare la struttura del codice
- `buildLargeFileChunkPayload()` con type='large-file-chunk', metadata chunkIndex/totalChunks
- `buildLargeFileChunkText()` che prepends metadata file-level prima del contenuto
- Branch in `syncToGsdMemory()`: file ≤32K → punto singolo (come S02), file >32K → chunking con hash-level incremental skip
- Logging dedicato: `[large-file] src/file.js indicizzato in N chunk (8000 max)`

**T02 — Metadata arricchiti per chunks:**
- `fullFileContext` opzionale passato a payload e text builder: allSignatures, exports, imports, symbolNames, gsdIds
- Combined signatures: unisce per-chunk + file-level fino a 50 totali
- Weighted header (SIGNATURES + exports + imports, max 1500 chars) posizionato PRIMA del metadata body per positional weight nell'embedding
- Backward compatible: funziona senza fullFileContext

**T03 — Verifica progetto reale:**
- Scan file system: solo 2 file superano 30K (gsd-qdrant-template.js a 46K, cli.js a 30.5K)
- gsd-qdrant-template.js è l'unico sopra la soglia di implementazione (32K) → chunked at 8000 (~6 chunk)
- cli.js è sopra 30K ma sotto 32K → indicizzato come singolo punto (comportamento corretto)
- Commento documentativo aggiunto sopra definizione soglia nel codice

### Risultati concreti
- gsd-qdrant-template.js: 41,904 chars → **6 chunk esatti** a maxChars=8000 (7.9K, 7.9K, 7.9K, 7.9K, 7.9K, 2K)
- Tutti i 104 test esistenti passano + 22 nuovi test large-file-chunk
- Syntax check OK su gsd-qdrant-template.js

## Verification

## Verifica Slice S03

### Test Unitari (vitest run src/large-file-chunk.test.js)
- **22/22 passati** — 14 test T01 + 8 test T02 per enriched payload, weighted header, backward compatibility
- Tutti i 96+ test esistenti passano ancora (5 file di test, ~104 totali)

### Verifica Funzionale
- gsd-qdrant-template.js: 41,904 chars → **6 chunk esatti** a maxChars=8000 ✓
- Payload type = `large-file-chunk` con metadata completi (chunkIndex/totalChunks/signatures/exports/imports) ✓
- File da 5K (<32K threshold): non triggera chunking → single point ✓

### Verifica Progetto Reale
- Scan file system: solo gsd-qdrant-template.js (46K) supera soglia 32K → chunked at 8000 (~6 chunk) ✓
- cli.js (30.5K): sopra 30K ma sotto 32K → singolo punto, comportamento corretto ✓

### Syntax Check
- `node -c src/gsd-qdrant-template.js` → ✅ no errors ✓

## Slice Goal Verification
✅ File ≤32K: un punto intero (come S02) — verificato con file da 5K
✅ File >32K: chunk da 8000 con type='large-file-chunk' e metadata file-level — gsd-qdrant-template.js → 6 chunk
✅ Solo ~1-2 file nel progetto reale superano la soglia — confermato (gsd-qdrant-template.js + cli.js)

## Requirements Advanced

- R014 — Validated: file >32K handled with 8000-char chunks instead of aggressive 1500-char splitting

## Requirements Validated

None.

## New Requirements Surfaced

None.

## Requirements Invalidated or Re-scoped

None.

## Operational Readiness

None.

## Deviations

"La soglia di chunking è 32000 (non 30K come menzionato nel goal del slice). Questo perché bge-m3 ha un limite reale di ~32K token, e il task plan T01 specifica esplicitamente 'content.length > 32000'. Il file gsd-qdrant-template.js è 41,904 chars (non 47K come stimato inizialmente), ma comunque sopra la soglia → chunking attivato correttamente. Nessun altro deviazione dal piano."

## Known Limitations

"cli.js (30.5K) è sopra i 30K del goal slice ma sotto la soglia di implementazione a 32K — viene indicizzato come singolo punto, non chunkato. Questo è corretto per il limite bge-m3 (~32K token), ma significa che se cli.js cresce oltre 32K in futuro, il chunking si attiverà automaticamente senza modifiche al codice."

## Follow-ups

"None — tutti i task del piano S03 sono completati. Il prossimo slice (S04) lavorerà sui metadata arricchiti nell'embedding text per file normali (non large-file), che è un lavoro separato e indipendente."

## Files Created/Modified

None.
