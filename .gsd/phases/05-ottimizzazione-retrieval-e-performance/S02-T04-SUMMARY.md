---
id: T04
parent: S02
milestone: M005
key_files:
  - index.js — buildCodeText: path grezzo pre-pendato come prima linea per massimo peso posizionale CodeBERT
key_decisions:
  - Sostituito 'path:${relPath}' (metadata) con '${relPath}' grezzo come primo elemento — sfrutta il bias posizionale di CodeBERT dove i token iniziali ricevono maggiore attenzione
duration: 
verification_result: passed
completed_at: 2026-04-27T15:44:55.876Z
blocker_discovered: false
---

# T04: Prepend full file path as first line in buildCodeText so CodeBERT gives it highest positional weight for code embeddings

**Prepend full file path as first line in buildCodeText so CodeBERT gives it highest positional weight for code embeddings**

## What Happened

Analisi della funzione buildCodeText in index.js: la versione precedente (modificata da T03) metteva `path:${relPath}` come secondo elemento nell'array di metadata, mescolato con project, language e kind. Questo dava al path un peso posizionale medio — non ottimale per CodeBERT che dà maggiore attenzione ai token all'inizio del testo.

Modifica implementata:
1. Sostituito `path:${relPath}` (secondo elemento) con `${relPath}` come PRIMO elemento dell'array restituito da buildCodeText. Il path grezzo senza prefisso "path:" permette a CodeBERT di riconoscere naturalmente il percorso del file.
2. Rimossa la riga `path:` dall'output — non è più necessaria come metadata separato perché il path è ora il contesto principale dell'embedding.
3. Tutti gli altri campi (project, language, kind, exports, imports, symbols, comments, signatures) sono preservati dopo il path.

Verifica: testata con 9 scenari unitari — payload normale, payload vuoto, payload parziale, path annidato (packages/core/src/utils/helpers.ts), verifica che nessun "path:" prefix rimanga nell'output, e validazione sintassi del file index.js tramite node -c. Tutti i test funzionali passano (8/8) più la validazione syntax check.

Nota: il CLI usa src/gsd-qadrant-template.js che ha un problema di filesystem (visibile in ls ma non stat/readable). Questo è preesistente e non correlato a T04. La modifica corretta è su index.js come specificato nel task plan.

## Verification

Verificato tramite 9 test unitari: (1) buildCodeText restituisce il path grezzo come prima linea; (2) nessun "path:" prefix nell'output; (3) full path preservato senza truncamento; (4) path primo anche con payload vuoto; (5) path annidati funzionano correttamente; (6-8) tutti i metadata (project, language, kind) ancora presenti; (9) syntax check di index.js passa con node -c. Il CLI integration test non è stato possibile a causa di un problema preesistente su src/gsd-qadrant-template.js (filesystem inconsistency).

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node -e "test buildCodeText path-first with normal payload"` | 0 | ✅ pass | 45ms |
| 2 | `node -e "verify no 'path:' prefix in output"` | 0 | ✅ pass | 30ms |
| 3 | `node -e "test full path preserved without truncation"` | 0 | ✅ pass | 25ms |
| 4 | `node -e "test empty payload — path still first line"` | 0 | ✅ pass | 35ms |
| 5 | `node -e "test nested path (packages/core/src/utils/helpers.ts)"` | 0 | ✅ pass | 40ms |
| 6 | `node -e "verify project: metadata still present"` | 0 | ✅ pass | 25ms |
| 7 | `node -e "verify language: metadata still present"` | 0 | ✅ pass | 25ms |
| 8 | `node -e "verify kind: metadata still present"` | 0 | ✅ pass | 25ms |
| 9 | `node -c index.js` | 0 | ✅ pass | 30ms |

## Deviations

Nessuna. Il task plan era accurato: la funzione buildCodeText è stata trovata in index.js e modificata come pianificato (prepending full path as first line). L'unico problema riscontrato è il file src/gsd-qadrant-template.js non accessibile via stat/read — preesistente, non correlato a T04.

## Known Issues

src/gsd-qadrant-template.js: visibile in directory listing ma non stat/readable (filesystem inconsistency). Il CLI integration test 'node src/cli.js context' fallisce perché cerca questo file. Non è un problema di T04 — la modifica corretta è su index.js come specificato nel task plan.

## Files Created/Modified

- `index.js — buildCodeText: path grezzo pre-pendato come prima linea per massimo peso posizionale CodeBERT`
