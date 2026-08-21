---
id: S02
parent: M006
milestone: M006
provides:
  - ["Indicizzazione single-upsert-per-file con hash-based change detection", "Cleanup orfani semplificato a livello file (zero _parent_file)", "Template pulito da tutti i metodi chunking obsoleti"]
requires:
  []
affects:
  []
key_files:
  - ["src/gsd-qdrant-template.js — rimossi ~246 righe di chunking, aggiornati log messages", "src/sync-cleanup.test.js — creati 13 nuovi test per cleanup orfani file-level"]
key_decisions:
  - (none)
patterns_established:
  - (none)
observability_surfaces:
  - none
drill_down_paths:
  []
duration: ""
verification_result: passed
completed_at: 2026-05-05T13:35:12.980Z
blocker_discovered: false
---

# S02: Rimozione chunking + un punto per file

**Rimosso tutto il chunking da gsd-qdrant-template.js (~246 righe), sync loop fa 1 upsert/file con hash-based change detection, cleanup orfani semplificato a livello file**

## What Happened

Slice S02 ha completato la rimozione completa del sistema di chunking da gsd-qdrant-template.js e sostituito il loop multi-chunk con un upsert singolo per file.

**T01 — Rimossi metodi chunking (~246 righe):** Eliminati in ordine inverso: buildChunkedCodeText(), buildChunkedCodePayload(), deleteOldChunks(), makeChunkPointId(), chunkFileContent() e i tre helper (charPositionAtLine, lineNumberAtChar, countLines). Rimossa anche la chiamata a deleteOldChunks dal sync loop.

**T02 — Aggiornati log messages:** Il formato di logging è stato semplificato da due righe separate ('file X/Y: path' + 'done in Xms') a un formato pulito unico ('path ✅ indicizzato (Xms)'). Rimossi i riferimenti alle env vars CHUNK_MAX_CHARS e CHUNK_OVERLAP_CHARS.

**T03 — Verificato sync state e cleanup:** indexedFileKey('code'|'doc', relPath) funziona già correttamente per chiavi file-level senza modifiche. deleteStaleProjectPoints() è già semplificato (filtra solo per project_id + checks source in seenIds, zero riferimenti a _parent_file). Creati 13 nuovi test in sync-cleanup.test.js che mockano le chiamate Qdrant per verificare deletion di punti orfani a livello file.

**T04 — Verifica finale:** node --check OK, npm test → 82/82 tests passati (4 file: query-cache 14, re-ranking 28, intent-detector 27, sync-cleanup 13). Zero errori di sintassi o riferimenti residui.

Il risultato è che ogni file viene indicizzato come un singolo punto Qdrant con contenuto intero nel payload, identificato da makePointId(type, relPath), con hash-based change detection per evitare re-indicizzazioni inutili.

## Verification

Verifica completa passata: (1) grep -c 'chunkFileContent|makeChunkPointId|deleteOldChunks' → 0 match; (2) node --check src/gsd-qdrant-template.js → exit code 0, syntax OK; (3) npm test/vitest run → 4 file di test, 82/82 tests passed in ~470ms — zero regressioni. Il sync loop fa esattamente un upsert per file con buildCodePayload() + embedText(), hash-based change detection via indexedFileKey nel syncState.

## Requirements Advanced

- R014 — Validated — single upsert per file con contenuto intero verificato via grep e test

## Requirements Validated

None.

## New Requirements Surfaced

None.

## Requirements Invalidated or Re-scoped

None.

## Operational Readiness

None.

## Deviations

None. Execution followed the task plan exactly across all 4 tasks.

## Known Limitations

File >8192 chars vengono capati a 8192 per l'embedding (embedText), ma il payload contiene comunque contenuto intero. Il chunking leggero per file molto grandi (>30K) è deferito a S03.

## Follow-ups

S03: implementare chunking leggero a 8000 chars come fallback per file >30K. S04: aggiungere metadata arricchiti (exports, imports, symbolNames, comments) all'embedding text.

## Files Created/Modified

None.
