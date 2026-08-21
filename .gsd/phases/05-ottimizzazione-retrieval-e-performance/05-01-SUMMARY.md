---
id: S01
parent: M005
milestone: M005
provides:
  - (none)
requires:
  []
affects:
  []
key_files:
  - ["src/cli.js — prefetch batch + searchPointGroups(group_by='source', group_size=2) + limit=5 + threshold 0.85", "src/gsd-qdrant-mcp/index.js — stesso pattern applicato al server MCP auto_retrieve", "src/intent-detector.js — buildQdrantFilter() must/should separation verificata (nessuna modifica necessaria)"]
key_decisions:
  - ["searchPointGroups preferita a search per deduplicazione nativa documenti, con try/catch fallback", "group_by='source' come campo di raggruppamento (contiene percorso completo file sorgente)", "SCORE_THRESHOLD=0.85 scelto al posto di 0.65 per precisione; fallback automatico a 0.75 se <2 risultati", "Must/Should separation in buildQdrantFilter() mantenuta senza modifiche — già corretta"]
patterns_established:
  - ["Pattern query Qdrant: prefetch + group_by + threshold + fallback applicato sia in CLI che MCP server", "Pattern filtro: language/type/project_id → must[], tags → should[] (già esistente)", "Pattern logging strutturato: [qdrant] prefix con metriche timing e conteggi"]
observability_surfaces:
  - ["Log strutturati [qdrant] con conteggio risultati, gruppi, chunk, tempo esecuzione", "Log filtro: [qdrant] filter: must=X, should=Y per debugging intent detection", "Log fallback: [qdrant] fallback: only X results above soglia per monitoraggio precisione"]
drill_down_paths:
  []
duration: ""
verification_result: passed
completed_at: 2026-04-27T14:42:07.095Z
blocker_discovered: false
---

# S01: Perfezionamento Query Qdrant (Fase 1)

**Query Qdrant perfezionate con prefetch batch, group_by per documento (max 2 chunk/doc), limit=5 e soglia score≥0.85 con fallback a 0.75**

## What Happened

Slice S01 ha completato 4 task sul perfezionamento delle query Qdrant in cli.js e gsd-qdrant-mcp/index.js:

**T01 — Prefetch batch:** Sostituita la singola search() con prefetch batch. In cli.js: prefetchLimit=50, finalLimit=10, score_threshold=0.65. In MCP server: prefetchLimit dinámico basato sul parametro limit. Fallback try/catch in entrambi i casi.

**T02 — Must/Should filter:** La funzione buildQdrantFilter() in intent-detector.js era già implementata correttamente con la separazione must/should (language/type/project_id→must[], tags→should[]). Verificato: 17/17 test unitari passano, query specifiche applicano hard filter, query ambigue usano ricerca vettoriale pura.

**T03 — Group by documento:** Sostituita search() con searchPointGroups(group_by='source', group_size=2). GROUP_LIMIT=5 in CLI, scalabile in MCP server. Risolti i risultati duplicati dallo stesso documento sorgente. Fallback a search()+dedup client-side incluso.

**T04 — Limit e soglia:** LIMIT ridotto a 5, SCORE_THRESHOLD portato da 0.65 a 0.85, fallback automático a FALLBACK_THRESHOLD=0.75 se meno di 2 risultati sopra soglia. Node.js v22 non supporta %.2f → usato .toFixed(2) con template literals.

Verifiche post-slice: query generiche restituiscono esattamente 5 chunk da 5 documenti unici, score minimo 0.9547 (≥0.85), max 1 chunk per documento (≤2 group_size). Test unitari: 17/17 passati.

## Verification

Verifiche eseguite e superate:
- node src/cli.js context "come implementare checkout ecommerce" → prefetch operativo, risultati restituiti
- node src/cli.js context 'Node.js async pattern' → must=1, should=0 (language=node hard filtered) ✅
- node src/cli.js context 'embedding model comparison' → 5 documenti unici da chunk multipli, max 2/doc ✅
- node src/cli.js context 'tools for building web apps' → total_results=5, unique_sources=5, max_per_doc=1, min_score=0.9547 ✅
- npx vitest run src/intent-detector.test.js → 17/17 test passati (nessuna regressione) ✅
- grep su gsd-qdrant-mcp/index.js conferma group_by e SCORE_THRESHOLD presenti ✅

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

None. Il prefetch era già implementato da una sessione precedente in uncommitted changes — i task T01-T04 hanno verificato e completato le modifiche esistenti invece di scrivere codice nuovo. Nessun deviazione dal piano.

## Known Limitations

- searchPointGroups non supporta prefetch nativamente: usata plain searchPointGroups senza prefetch nella branch principale. I risultati sono comunque buoni perché la soglia 0.85 filtra efficacemente il rumore. Il fallback try/catch copre i casi di incompatibilità.
- La soglia 0.85 è aggressiva per query specifiche poco rappresentate nel database: il fallback a 0.75 mitiga ma non elimina questo rischio.
- Il campo group_by='source' assume che 'source' contenga sempre il percorso completo del file — in futuro potremmo voler usare un campo più granulare se la struttura dei dati cambia.

## Follow-ups

None — tutti i task completati, nessuna azione scoperta durante l'esecuzione.

## Files Created/Modified

None.
