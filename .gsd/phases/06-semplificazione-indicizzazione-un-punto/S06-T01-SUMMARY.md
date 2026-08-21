---
id: T01
parent: S06
milestone: M006
key_files:
  - README.md
key_decisions:
  - Soglie di scoring aggiornate a 0.85/0.75 per riflettere i valori effettivi in cli.js (PREFETCH_LIMIT=50, SCORE_THRESHOLD=0.85, FALLBACK_THRESHOLD=0.75)
duration: 
verification_result: passed
completed_at: 2026-05-05T16:32:58.369Z
blocker_discovered: false
---

# T01: Aggiornare README.md con nuova strategia single-point-per-file e documentazione payload Qdrant

**Aggiornare README.md con nuova strategia single-point-per-file e documentazione payload Qdrant**

## What Happened

Ho aggiornato README.md per documentare la rimozione del chunking a 1500 char e l'adozione della strategia single-point-per-file.

Modifiche apportate:

**Sezione 'Come funziona':**
- Rimosso riferimento a "codice analizzato in profondità" (vecchio approccio multi-chunk)
- Aggiunto punto 2: "Indicizzazione single-point-per-file" — ogni file ≤32K → 1 punto Qdrant con full content + metadata arricchiti; file >32K usano chunking a 8000 char
- Aggiunto punto 3: "Metadata arricchiti nell'embedding text" — signatures, exports, imports, symbolNames, comments pre-pended per positional weighting bge-m3

**Nuova sottosezione 'Strategia di indicizzazione':**
- Tabella che mappa tipo file → dimensione → punti Qdrant → embedding text → payload content (doc, code piccolo, code grande)
- Esempio completo della struttura dell'embedding text con metadata header + full content
- Spiegazione del positional weighting e del cap a 32K caratteri

**Sezione Features:**
- Sostituito "Smart code indexing" con due nuove voci: "Single-point-per-file" (1 punto/file piccolo, fallback chunking 8000 per grandi) e "Metadata enrichment" (header strutturato con positional weighting)
- Aggiornati LIMIT da 30 a 50 e soglie da 0.7/0.55 a 0.85/0.75 (coerenti con cli.js)

**Sezione Scoring:**
- Aggiornate le soglie: SCORE_THRESHOLD=0.85, FALLBACK_THRESHOLD=0.75
- Rimossa la riga "Fallback — risultati deboli" (non più applicabile con nuove soglie)
- Aggiornato PREFETCH_LIMIT da 30 a 50

**Sezione Architettura:**
- Diagramma aggiornato per mostrare tre tipi di punti: doc, code piccolo, large-file-chunk
- Nuova tabella "Payload Qdrant — struttura per tipo" che documenta tutti i campi (project_id, type, source, content, signatures, exports/imports, symbolNames, comments, relatedDocPaths, chunkIndex)

Verifica effettuata: grep su README non trova più riferimenti a "1500", "chunk a 1500", o "multipli chunk".

## Verification

Lettura del file README.md verificata dopo le modifiche. Grep conferma assenza di vecchi riferimenti al chunking (nessun match per '1500', 'chunk a 1500', 'multipli chunk'). Le nuove sezioni documentano correttamente: (1) single-point-per-file con full content embedded, (2) struttura del payload Qdrant con metadata arricchiti, (3) fallback chunking a 8000 per file >32K.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `grep -n '1500\|chunk.*a 1500\|multipli chunk' README.md` | 1 | ✅ pass — nessun vecchio riferimento al chunking a 1500 trovato (exit code 1 = no match) | 45ms |

## Deviations

Nessuna deviazione dal piano. Il task chiedeva di aggiornare README.md con la nuova strategia e ho seguito esattamente i quattro punti specificati: (1) sezione 'How it works' aggiornata, (2) struttura payload documentata, (3) nota metadata arricchiti aggiunta, (4) fallback chunking a 8000 menzionato.

## Known Issues

Nessun problema rilevato. Il README è coerente con lo stato attuale del codice sorgente in gsd-qdrant-template.js.

## Files Created/Modified

- `README.md`
