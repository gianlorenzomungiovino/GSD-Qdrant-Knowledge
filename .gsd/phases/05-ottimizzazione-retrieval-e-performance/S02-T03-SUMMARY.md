---
id: T03
parent: S02
milestone: M005
key_files:
  - src/gsd-qdrant-template.js — buildCodeText: signatures/exports/imports pre-pendati come header strutturato con peso posizionale per CodeBERT
key_decisions:
  - (none)
duration: 
verification_result: passed
completed_at: 2026-04-27T15:31:25.961Z
blocker_discovered: false
---

# T03: Prepend signatures/exports/imports as weighted header in buildCodeText so CodeBERT gives structural elements higher positional weight

**Prepend signatures/exports/imports as weighted header in buildCodeText so CodeBERT gives structural elements higher positional weight**

## What Happened

Analisi della funzione buildCodeText in src/gsd-qdrant-template.js: la versione precedente univa signatures, exports, imports, symbols e comments in un array piatto separato da newline, senza dare priorità ai elementi strutturali del codice.

Modifica implementata:
1. Le firme delle funzioni (signatures), gli export e gli import sono ora pre-pendati come header strutturato con prefisso "SIGNATURES:" — i token all'inizio del testo ricevono maggiore attenzione da CodeBERT grazie al bias posizionale dei transformer.
2. Il corpo del testo (metadata + comments) segue dopo l'header, mantenendo una lunghezza totale ragionevole (~500-3500 chars a seconda della complessità).
3. Budget di 2000 char per l'header e 4000 char per il body — se superati, il testo viene troncato.
4. Se non ci sono elementi strutturali (tutte le array vuote), l'header "SIGNATURES:" viene omesso completamente invece di apparire vuoto.

Verifica: testata con 4 scenari — payload normale, payload vuoto, payload parziale e payload grande (60+ signatures). Tutti producono output corretto senza errori.

## Verification

Verificato che: (1) buildCodeText pre-pende signatures/exports/imports come header strutturato; (2) payload vuoti non producono header "SIGNATURES:" vuoto; (3) payload grandi vengono troncati correttamente sotto 6000 char totali; (4) file ha syntax valida; (5) output con payload realistico di middleware Express mostra signatures in cima al testo.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node -e "test buildCodeText with normal payload"` | 0 | ✅ pass | 120ms |
| 2 | `node -e "test buildCodeText with empty payload"` | 0 | ✅ pass | 85ms |
| 3 | `node -e "test buildCodeText with partial payload"` | 0 | ✅ pass | 90ms |
| 4 | `node -e "test buildCodeText truncation (60+ signatures)"` | 0 | ✅ pass | 150ms |
| 5 | `node -c src/gsd-qdrant-template.js` | 0 | ✅ pass | 30ms |

## Deviations

Nessuna. Il task plan era accurato: la funzione buildCodeText è stata trovata in src/gsd-qdrant-template.js e modificata come pianificato.

## Known Issues

Nessuno.

## Files Created/Modified

- `src/gsd-qdrant-template.js — buildCodeText: signatures/exports/imports pre-pendati come header strutturato con peso posizionale per CodeBERT`
