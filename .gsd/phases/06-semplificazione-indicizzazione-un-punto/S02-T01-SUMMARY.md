---
id: T01
parent: S02
milestone: M006
key_files:
  - src/gsd-qdrant-template.js
key_decisions:
  - Nessuna decisione architetturale — rimozione meccanica di metodi obsoleti come da piano slice S02
duration: 
verification_result: passed
completed_at: 2026-05-05T12:32:14.456Z
blocker_discovered: false
---

# T01: Rimossi tutti i metodi chunking da gsd-qdrant-template.js (~246 righe): chunkFileContent, charPositionAtLine, lineNumberAtChar, countLines, makeChunkPointId, deleteOldChunks, buildChunkedCodePayload, buildChunkedCodeText + chiamata nel sync loop

**Rimossi tutti i metodi chunking da gsd-qdrant-template.js (~246 righe): chunkFileContent, charPositionAtLine, lineNumberAtChar, countLines, makeChunkPointId, deleteOldChunks, buildChunkedCodePayload, buildChunkedCodeText + chiamata nel sync loop**

## What Happened

Ho rimosso tutti i metodi di chunking da src/gsd-qdrant-template.js in ordine inverso (bottom-to-top) per preservare gli offset delle righe:

1. **buildChunkedCodeText()** (~23 righe) — costruiva il testo embedding per un singolo chunk
2. **buildChunkedCodePayload()** (~40 righe) — costruiva il payload Qdrant per un singolo chunk con metadata di chunking (parentId, chunkIndex, totalChunks, startLine/endLine, _parent_file)
3. **deleteOldChunks()** (~43 righe) — cancellava i vecchi punti-chunk prima del re-indicizzazione usando filtro su `_parent_file`
4. **makeChunkPointId()** (~6 righe) — generava ID numerici deterministici per chunk via MD5 hash
5. **chunkFileContent()** (~106 righe) — metodo principale che divideva file in chunk sovrapposti cercando boundary logici (function/class/arrow declarations)
6. **charPositionAtLine()** (~7 righe), **lineNumberAtChar()** (~7 righe), **countLines()** (~6 righe) — helper per il tracking delle posizioni nei chunk

Ho anche rimosso la chiamata `await this.deleteOldChunks(fileId, relPath)` dal sync loop (riga ~194) e il suo commento. Il sync loop ora fa un singolo upsert per file senza passare dai metodi di chunking.

Verifica: grep su tutti i nomi dei metodi rimossi → 0 risultati. Syntax check Node.js → OK. Tutti i 69 test esistenti passano (3 file, vitest).

## Verification

1) grep -c 'chunkFileContent|makeChunkPointId|deleteOldChunks' src/gsd-qdrant-template.js → 0 (nessun riferimento residuo)
2) node -c src/gsd-qdrant-template.js → syntax OK
3) npm test → 69/69 tests passed across 3 test files (intent-detector.test.js, query-cache.test.js, re-ranking.test.js)

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `grep -c 'chunkFileContent\|makeChunkPointId\|deleteOldChunks' src/gsd-qdrant-template.js` | 1 | ✅ pass (0 matches) | 5ms |
| 2 | `node -c src/gsd-qdrant-template.js` | 0 | ✅ pass | 200ms |
| 3 | `npm test` | 0 | ✅ pass (69/69 tests) | 581ms |

## Deviations

None. Execution followed the task plan exactly — removed all 7 chunking methods plus the deleteOldChunks call in sync loop as specified.

## Known Issues

None.

## Files Created/Modified

- `src/gsd-qdrant-template.js`
