---
id: M011
title: "Riqualificazione CLI context e unificazione scoring"
status: complete
completed_at: 2026-06-06T14:25:47.835Z
key_decisions:
  - Unificazione scoring su calculateCompositeScore centralizzata in re-ranking.js
  - Pattern detection via regex con PATTERN_DB centralizzato (zero-LLM)
  - Two-phase semantic search per espansione concetti senza LLM esterni
  - Independent try/catch per sezione output per resilienza
  - Two distinct findRelatedDocs functions per casi d'uso diversi
key_files:
  - src/re-ranking.js
  - src/cli.js
  - src/pattern-detection.js
  - src/pattern-detection.test.js
  - src/related-concepts.js
  - src/related-concepts.test.js
  - src/related-docs.js
  - src/gsd-qdrant-mcp/index.js
  - src/gsd-qdrant-template.js
lessons_learned:
  - getTopPatterns deve ricevere raw ranked results, non oggetti pattern pre-computati
  - Due funzioni findRelatedDocs distinte per array-based vs single-source use cases
  - Quality of keyword extraction limita related concepts per query molto brevi o tecniche
  - Test coverage di 160 test ha catturato zero regressioni su 19 file modificati
---

# M011: Riqualificazione CLI context e unificazione scoring

**CLI context trasformato da JSON grezzo a tabella markdown strutturata con pattern detection, concetti correlati espansi semanticamente e documentazione correlata — tutti e 3 gli entry point unificati su composite score**

## What Happened

M011 ha completato la riqualificazione completa del CLI context command e l'unificazione della formula di scoring su tutti e 3 gli entry point.

**S01: Unificazione formula scoring su composite** — Implementata calculateCompositeScore() in src/re-ranking.js con formula 0.6×similarity + 0.15×recency + 0.05×importance + boosts. Tutti e 3 gli entry point (CLI, MCP, Template) aggiornati per usare la stessa funzione con threshold 0.70/0.48. 15 unit test aggiunti.

**S02: CLI output redesign tabella e pattern detection** — Creato pattern-detection.js con PATTERN_DB centralizzato (10+ pattern tecnologici). Aggiunta formatResultsForTable() in re-ranking.js per produrre tabella markdown con colonne File|Descrizione|Progetto|Tecnica, header pattern in evidenza, e footers con contenuti troncati. 67 test unitari (pattern-detection.test.js + re-ranking.test.js).

**S03: CLI conceptual expansion concetti e docs correlati** — Creato related-concepts.js con two-phase semantic search (keyword extraction → secondary Qdrant search → overlap filtering). Aggiunta formatConceptsSection() per sezioni markdown "Concetti correlati" e "Documentazione correlata" sotto la tabella. Creato related-docs.js per correlazione documentazione con GSD ID extraction. 160 test totali su 5 file, zero regressioni.

**Risultato complessivo:** 19 file sorgente modificati, 2672 insertions, 528 deletions. Zero chiamate LLM esterne — tutto euristiche Node.js. CLI context ora produce output analitico strutturato invece di JSON grezzo.

## Success Criteria Results

- [x] CLI e MCP usano lo stesso composite score con threshold 0.70/0.48 — S01 unifica tutti e 3 gli entry point su calculateCompositeScore
- [x] CLI context restituisce tabella strutturata (File|Descrizione|Progetto|Tecnica) invece di JSON grezzo — S02 formatResultsForTable con 4 colonne
- [x] Pattern tecnologici rilevati automaticamente e mostrati in evidenza — S02 PATTERN_DB + getTopPatterns con header pattern in bold
- [x] Concetti correlati espansi semanticamente con descrizioni leggibili — S03 two-phase search con descrizioni (summary > content[:100] > basename)
- [x] Documentazione correlata mostrata solo se presente nel DB — S03 findRelatedDocs con GSD ID extraction (M\d{3}|S\d{2}|T\d{2}|R\d{3}|D\d{3})
- [x] Zero chiamate a LLM esterni — tutto euristiche Node.js — verificato in tutti e 3 gli slice

## Definition of Done Results

- [x] All slices [x] completed — S01 (4/4 tasks), S02 (4/4 tasks), S03 (3/3 tasks)
- [x] Summaries exist — S01-SUMMARY.md, S02-SUMMARY.md, S03-SUMMARY.md present
- [x] Integrations work — 160/160 tests pass across 5 test files, zero regressions
- [x] Code changes verified — 19 source files modified, 2672 insertions, 528 deletions

## Requirement Outcomes

- R001: Active → Validated — formatResultsForTable produce tabella markdown con colonne corrette, verificato con 34 test unitari
- R002: Active → Validated — detectPatterns rileva 10+ pattern tecnologici, verificato con 33 test unitari

## Deviations

["S02 T03: getTopPatterns internamente chiama detectPatterns — passato ranked direttamente invece di pre-computed pattern objects", "S02 T04: usato vitest invece di node:test per coerenza con infrastruttura esistente"]

## Follow-ups

["Valutare terminale-aware truncation (COLS env var) per content/summary", "Considerare link reali ai file nella colonna File della tabella", "Monitorare keyword extraction quality in produzione per query brevi/tecniche", "Valutare threshold di rilevanza per related concepts display"]
