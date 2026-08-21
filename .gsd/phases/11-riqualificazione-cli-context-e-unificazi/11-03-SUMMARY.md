---
id: S03
parent: M011
milestone: M011
provides:
  - Related concepts with descriptions for CLI context output
  - Documentation correlation sharing GSD IDs with code results
  - formatConceptsSection markdown formatter for dual-section output
  - Zero-LLM heuristic concept expansion
requires:
  []
affects:
  []
key_files:
  - src/related-concepts.js
  - src/related-concepts.test.js
  - src/re-ranking.js
  - src/re-ranking-concepts.test.js
  - src/cli.js
  - src/related-docs.js
  - src/cli-concepts.test.js
key_decisions:
  - Independent try/catch per section (concepts + docs) so one failure doesn't prevent the other from rendering
  - Two distinct findRelatedDocs functions: array-based in related-docs.js (CLI context) vs single-source in related-concepts.js (concept-to-doc correlation)
  - Index-based numbering for concepts — null entries skip content but increment counter
  - Description truncation at 120 chars for CLI readability
  - GSD ID extraction pattern: M\d{3}|S\d{2}|T\d{2}|R\d{3}|D\d{3}
patterns_established:
  - Two-phase semantic search: primary results → keyword extraction → secondary search → overlap filtering
  - Independent error handling per output section for resilience
  - Array-based vs single-source function signatures for different use cases
  - Heuristic-only concept expansion (no external LLM calls)
observability_surfaces:
  - [related-concepts] keyword count → secondary search count → filtered count pipeline
  - [related-docs] GSD ID count → hit count → grouped count
  - [retrieval] concepts formatting error logging
drill_down_paths:
  - .gsd/milestones/M011/slices/S03/tasks/T01-SUMMARY.md
  - .gsd/milestones/M011/slices/S03/tasks/T02-SUMMARY.md
  - .gsd/milestones/M011/slices/S03/tasks/T03-SUMMARY.md
duration: ""
verification_result: passed
completed_at: 2026-06-06T14:20:00.125Z
blocker_discovered: false
---

# S03: CLI conceptual expansion concetti e docs correlati

**CLI context command now shows related concepts with descriptions and documentation correlation below the results table using heuristic Node.js**

## What Happened

S03 completed all 3 tasks to expand the CLI context command with related concepts and documentation correlation.

**T01** created the `related-concepts` module (`src/related-concepts.js`) implementing a two-phase search pipeline: extract keywords from primary ranked results, perform a secondary Qdrant search with those keywords, then filter out results already present in the primary set. The module includes description derivation (summary > content[:100] > basename) and comprehensive observability logging. 40 unit tests in `related-concepts.test.js`.

**T02** added `formatConceptsSection` to `src/re-ranking.js` producing markdown sections (`## Concetti correlati` and `## Documentazione correlata`) below the results table. Each section wrapped in independent try/catch so one failure doesn't prevent the other. Index-based numbering for concepts with null entry handling. Description truncation at 120 chars for readability. 24 unit tests in `re-ranking-concepts.test.js`.

**T03** integrated both modules into the CLI context command. Created `related-docs.js` as a separate module with array-based signature (takes array of GSD IDs from ranked results, returns grouped documentation). GSD ID extraction scans payload.relatedDocIds, source paths, and content for patterns M\d{3}|S\d{2}|T\d{2}|R\d{3}|D\d{3}. Integration tests in `cli-concepts.test.js` (46 tests).

All 160 tests pass across 5 test files with zero regressions in existing test suites.

## Verification

All 160 tests pass across 5 test files (pattern-detection.test.js, re-ranking.test.js, related-concepts.test.js, re-ranking-concepts.test.js, cli-concepts.test.js). All 4 S03 files pass syntax check (related-concepts.js, related-docs.js, re-ranking.js, cli.js). Integration wiring confirmed: findRelatedConcepts from ./related-concepts, findRelatedDocs from ./related-docs, formatConceptsSection from ./re-ranking — all imported and called in cli.js runContext. Observability logs verified: [related-concepts] with keyword/secondary/filtered counts, [related-docs] with GSD ID/doc counts, [retrieval] for formatting errors. Zero external LLM calls — all heuristic Node.js.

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

None.

## Known Limitations

Related concepts depend on keyword extraction quality — very short or highly technical queries may yield fewer related concepts. Documentation correlation only finds docs sharing GSD IDs with code results; docs not linked to code entries won't appear.

## Follow-ups

Monitor keyword extraction quality in production. Consider adding a relevance threshold for related concepts display. Documentation correlation could be enhanced with semantic search on doc content in a future slice.

## Files Created/Modified

None.
