# M006: Semplificazione indicizzazione: un punto per file con metadata arricchiti

**Vision:** Rimuovere il chunking aggressivo (1500 chars) che frammenta i file in snippet inutilizzabili. Ogni file diventa un singolo punto Qdrant con contenuto intero + metadata strutturati (exports, imports, symbolNames, comments) prepended all'embedding per compensare la diluizione semantica. Obiettivo: restituire codice completo e riutilizzabile invece di frammenti architettonicamente corretti ma praticamente inutili.

## Success Criteria

- Lo sync indicizza ogni file come singolo punto Qdrant con contenuto intero (non chunkato a 1500)
- I metadata arricchiti (exports, imports, symbolNames, comments) sono prepended all'embedding text
- File >30K chars gestiti con chunking leggero a 8000 (fallback, non default)
- Zero metodi di chunking residui nel codice (chunkFileContent, makeChunkPointId, deleteOldChunks rimossi)
- DB Qdrant pulito: zero punti orfani dopo re-index
- Auto-retrieve MCP hook compatibile con nuovi payload (formatContext funziona senza modifiche)

## Slices

- [x] **S01: S01** `risk:medium` `depends:[]`
  > After this: Il DB contiene solo punti-file interi, zero chunk orfani

- [x] **S02: S02** `risk:medium` `depends:[]`
  > After this: Lo sync indicizza ogni file come singolo punto con contenuto intero nel payload

- [x] **S03: S03** `risk:medium` `depends:[]`
  > After this: File >30K vengono chunkati a 8000 chars (non 1500), tutti gli altri restano interi

- [x] **S04: S04** `risk:medium` `depends:[]`
  > After this: L'embedding di ogni file include path, exports, imports, symbolNames, comments prima del contenuto

- [x] **S05: S05** `risk:medium` `depends:[]`
  > After this: Sync → search → verifica payload completo su progetto di test con Qdrant reale

- [x] **S06: S06** `risk:medium` `depends:[]`
  > After this: README aggiornato con nuova strategia. Auto-retrieve MCP funziona con i nuovi payload.

## Boundary Map

Not provided.
