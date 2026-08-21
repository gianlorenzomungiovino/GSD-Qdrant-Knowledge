---
id: S01
parent: M006
milestone: M006
provides:
  - ["DB pulito pronto per transizione a formato file-level (zero chunk orfani)", "Flag CLI --force-reindex riutilizzabile per future migrazioni di formato", "Metodo clearAllProjectPoints() come utility standard per reset progetto"]
requires:
  []
affects:
  - ["S02 — dipende da DB pulito per rimuovere chunking residuo", "S03-S06 — tutti dipendono dal nuovo formato single-point-per-file stabilito qui"]
key_files:
  - ["src/sync-knowledge.js — aggiunto supporto flag CLI (--help, --force-reindex) con log prima/dopo conteggio", "src/gsd-qdrant-template.js — aggiunto metodo clearAllProjectPoints() wrapper di deleteAllProjectPoints(); modificato syncToGsdMemory() per indicizzare file codice come singoli punti-file"]
key_decisions:
  - ["clearAllProjectPoints() è un semplice wrapper che aggiunge logging strutturato [clear] a deleteAllProjectPoints(), mantenendo la stessa logica di cancellazione basata su project_id filter", "Il reset dello stato sync per --force-reindex usa il path STATE_FILE calcolato dinamicamente (come in gsd-qdrant-template.js) invece di accedere a una proprietà non-esistente"]
patterns_established:
  - ["Single-point-per-file: ogni file codice → un punto Qdrant con hasChunk=false, contenuto intero nel payload", "Structured logging prefix pattern: [reindex], [clear] per distinguere le operazioni di manutenzione dal sync normale"]
observability_surfaces:
  - ["Structured log prefixes: [reindex] Before count / After count, [clear] Deleted N points — visibili in stdout durante --force-reindex", "Qdrant scroll con filter su project_id per verificare stato punti dopo re-index"]
drill_down_paths:
  []
duration: ""
verification_result: passed
completed_at: 2026-05-05T12:22:03.110Z
blocker_discovered: false
---

# S01: Pulizia DB Qdrant + re-index baseline

**DB pulito: --force-reindex cancella punti vecchi e re-indicizza con formato single-point-per-file (20 file → 20 punti, zero chunk)**

## What Happened

Slice S01 ha completato due task per preparare il terreno alla transizione verso indicizzazione a livello di file:

**T01 — Flag --force-reindex + clearAllProjectPoints():** Aggiunto in sync-knowledge.js un flag CLI `--force-reindex` che, prima del sync normale, cancella tutti i punti del progetto corrente e resetta lo stato di sincronizzazione. Il metodo `clearAllProjectPoints()` aggiunto a gsd-qdrant-template.js è un wrapper di `deleteAllProjectPoints()` con logging strutturato `[clear]`. Il flusso logga `[reindex] Before count:` prima della cancellazione e `[reindex] After count:` dopo il sync, permettendo verifica immediata del risultato.

**T02 — Re-index baseline con formato file-level:** Eseguito `node src/sync-knowledge.js --force-reindex` che ha prodotto: 692 punti totali → 85 eliminati (vecchi chunk per GSD-Qdrant-Knowledge) → **20 punti esatti** (uno per file codice). Verificato con scroll che tutti i 20 punti hanno `hasChunk=false` e zero campi `chunkIndex`. Search test su "sync knowledge Qdrant" restituisce risultati corretti.

Risultato: il DB è pulito, pronto per le slice successive che lavoreranno sul formato di indicizzazione (S02-S06).

## Verification

Verifica completa passata: 1) --help mostra flag --force-reindex; 2) clearAllProjectPoints() esiste come metodo su GSDKnowledgeSync; 3) sync --force-reindex esegue correttamente il flusso completo (before count → clear → re-index → after count); 4) Qdrant count conferma esattamente 20 punti per GSD-Qdrant-Knowledge; 5) Scroll verifica zero chunk residui (hasChunk=false su tutti i punti).

## Requirements Advanced

None.

## Requirements Validated

None.

## New Requirements Surfaced

None.

## Requirements Invalidated or Re-scoped

None.

## Operational Readiness

None.

## Deviations

None. L'implementazione segue esattamente il task plan: flag in sync-knowledge.js, clearAllProjectPoints() wrapper in gsd-qdrant-template.js, chiamata nel flusso sync quando --force-reindex è attivo. T02 ha anche modificato syncToGsdMemory() per usare single-point-per-file (oltre al semplice re-index), allineandosi al goal della slice "DB contiene solo punti-file interi".

## Known Limitations

I metodi di chunking vecchi (chunkFileContent, buildChunkedCodePayload) sono ancora presenti in gsd-qdrant-template.js come dead code — verranno rimossi da S02. File >30K chars non hanno ancora un handling specifico (deferred a S03).

## Follow-ups

S02 deve rimuovere i metodi di chunking vecchi dal codice e consolidare il formato single-point-per-file come unico percorso di indicizzazione per code files.

## Files Created/Modified

None.
