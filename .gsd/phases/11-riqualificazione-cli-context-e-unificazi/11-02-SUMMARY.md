---
id: S02
parent: M011
milestone: M011
provides:
  - Tabella markdown strutturata per output CLI context
  - Motore pattern detection tecnologico
  - Formatter table con header/footer/footers
requires:
  []
affects:
  []
key_files:
  - src/pattern-detection.js
  - src/re-ranking.js
  - src/cli.js
  - src/pattern-detection.test.js
  - src/re-ranking.test.js
key_decisions:
  - getTopPatterns accetta raw ranked results (non pre-computed pattern objects) — chiama internamente detectPatterns su ciascun result
  - formatResultsForTable usa try/catch per sezione per garantire output parziale in caso di errore
  - CLI passa ranked direttamente a getTopPatterns invece di pattern pre-computati
patterns_established:
  - Pattern detection via regex con PATTERN_DB centralizzato
  - Table formatter con header + table + footers structure
  - CLI output markdown-first con JSON fallback
observability_surfaces:
  - Log [qdrant] con counts e threshold
  - Log [retrieval] con timing e info trimming
  - Errore [retrieval] table formatting failed su fallback
drill_down_paths:
  []
duration: ""
verification_result: passed
completed_at: 2026-06-06T13:42:36.013Z
blocker_discovered: false
---

# S02: CLI output redesign tabella e pattern detection

**CLI context restituisce tabella markdown strutturata (File|Descrizione|Progetto|Tecnica) con pattern rilevati in evidenza invece di JSON grezzo**

## What Happened

## Cosa è successo

### T01: Motore di rilevamento pattern tecnologici
Creato `src/pattern-detection.js` con:
- `PATTERN_DB`: dizionario di 10+ pattern tecnologici (React, Next.js, TypeScript, Express, Redis, PostgreSQL, Docker, Vitest, Vite, Turborepo, Cypress, NestJS, DECISIONS, ROADMAP)
- `detectPatterns(source, summary, content, type)`: scansiona i campi usando RegExp case-insensitive e restituisce `{categories: {label: Set}}`
- `getTopPatterns(patternsOrResults)`: aggrega i pattern da più risultati, normalizza input (payload-wrapped o diretto), restituisce `{categories: {label: [{label, count}]}}`

### T02: Formatter tabella markdown per output CLI
Aggiunta `formatResultsForTable(results, patterns)` a `src/re-ranking.js`:
- Header: `**Pattern rilevati:** label1, label2` (se pattern presenti)
- Tabella: colonne File (con anchor link), Descrizione, Progetto, Tecnica (type/language)
- Footer: contenuti troncati sotto ogni risultato (summary max 80 char, content max 200 char)
- Error handling: try/catch per sezione (header, table, footers) per produrre output parziale in caso di errore

### T03: Integrazione formatter tabella nel CLI context
Modificata `src/cli.js` nella funzione `runContext`:
- Import aggiunti: `formatResultsForTable` da re-ranking, `getTopPatterns` da pattern-detection
- Dopo i log `[qdrant]` e `[retrieval]`, chiamata a `getTopPatterns(ranked)` seguito da `formatResultsForTable(ranked, topPatterns)`
- Output: `header + table + footers` con fallback JSON in try/catch
- Deviazione: passato `ranked` direttamente a `getTopPatterns` invece di pre-computed pattern objects (getTopPatterns chiama internamente detectPatterns)

### T04: Test unitari pattern detection e tabella
Creati due file di test con vitest:
- `src/pattern-detection.test.js`: 33 test (PATTERN_DB completeness, detectPatterns per categoria, getTopPatterns aggregation, edge cases)
- `src/re-ranking.test.js`: 34 test (formatResultsForTable columns, pattern header, content footers, null/empty handling, truncation, existing exports intact)
- Risultato: 67/67 passati, 0 failure, 267ms

## Deviazioni dal piano
- T03: getTopPatterns internamente chiama detectPatterns — passare oggetti pattern pre-computati produce risultati vuoti. Corretto passando ranked direttamente.
- T04: usato vitest invece di node:test per coerenza con l'infrastruttura esistente.

## Verification

Tutte le verifiche passate:
- T01: detectPatterns restituisce categorie con etichette rilevate correttamente; getTopPatterns aggrega e normalizza gli input
- T02: formatResultsForTable produce markdown table con header pattern, colonne corrette (File|Descrizione|Progetto|Tecnica), e footers con contenuti
- T03: CLI syntax check OK, imports risolvono correttamente, integrazione completa con fallback JSON in try/catch
- T04: 67 test su 2 file — tutti passati (0 failure)
- Flusso completo verificato: ranked → getTopPatterns → formatResultsForTable → output markdown con header pattern e tabella strutturata

## Requirements Advanced

- R001 — CLI output da JSON grezzo a tabella markdown strutturata con colonne File|Descrizione|Progetto|Tecnica
- R002 — Pattern tecnologici rilevati automaticamente e mostrati in evidenza nell'intestazione

## Requirements Validated

- R001 — formatResultsForTable produce tabella markdown con colonne corrette, header pattern, e footers — verificato con test funzionali e 34 test unitari
- R002 — detectPatterns rileva 10+ pattern tecnologici con regex, getTopPatterns aggrega e normalizza — verificato con 33 test unitari

## New Requirements Surfaced

None.

## Requirements Invalidated or Re-scoped

None.

## Operational Readiness

None.

## Deviations

- T03: getTopPatterns internamente chiama detectPatterns — passato ranked direttamente invece di pre-computed pattern objects per evitare risultati vuoti
- T04: usato vitest invece di node:test per coerenza con infrastruttura esistente

## Known Limitations

- Pattern detection usa solo regex — non riconosce pattern complessi o dipendenze transitive
- Tabella non include link reali ai file (anchor # placeholder) — S03 aggiungerà espansione concetti e docs
- Content truncation fissa a 200 char per content e 80 per summary — non adattiva al terminale

## Follow-ups

- S03: conceptual expansion con concetti correlati e documentazione utile sotto la tabella
- Valutare se aggiungere link reali ai file nella colonna File
- Considerare terminale-aware truncation (COLS env var)

## Files Created/Modified

None.
