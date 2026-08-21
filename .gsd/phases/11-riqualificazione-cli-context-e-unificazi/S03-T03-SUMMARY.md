---
id: T03
parent: S03
milestone: M011
key_files:
  - src/cli.js
  - src/related-docs.js
  - src/cli-concepts.test.js
key_decisions:
  - findRelatedDocs created as separate module (related-docs.js) with array-based signature, distinct from existing findRelatedDocs in related-concepts.js which takes single source/payload
  - Concepts section wrapped in independent try/catch so one section's error doesn't prevent table output
  - GSD ID extraction from ranked results scans payload.relatedDocIds, source paths, and content for pattern M\d{3}|S\d{2}|T\d{2}|R\d{3}|D\d{3}
duration: 
verification_result: passed
completed_at: 2026-06-06T14:16:07.320Z
blocker_discovered: false
---

# T03: Integrated related concepts and docs into CLI context command with new related-docs module and integration tests

**Integrated related concepts and docs into CLI context command with new related-docs module and integration tests**

## What Happened

Implemented T03 by modifying cli.js, creating related-docs.js, and creating cli-concepts.test.js.

1. Modified src/cli.js:
   - Added `formatConceptsSection` to the re-ranking import
   - Added `findRelatedConcepts` import from `./related-concepts`
   - Added `findRelatedDocs` import from `./related-docs`
   - In runContext, after formatResultsForTable and before console.log, added a try/catch block that:
     a. Calls findRelatedConcepts(sync.client, sync.collectionName, query, ranked)
     b. Calls findRelatedDocs(sync.client, sync.collectionName, ranked)
     c. Calls formatConceptsSection(concepts, relatedDocs)
     d. Appends the concepts section to tableOutput.footers
   - Wrapped in try/catch so if concepts formatting fails, table-only output still renders

2. Created src/related-docs.js:
   - Implements findRelatedDocs(client, collectionName, rankedResults, options)
   - Extracts GSD IDs (M001, S01, T02, R001, D003) from all ranked results (from payload.relatedDocIds, source paths, and content)
   - Builds embedding from GSD IDs and performs Qdrant search for docs (type='doc')
   - Groups results by shared GSD IDs, returns [{ids, docPaths, descriptions}]
   - Compatible with formatConceptsSection expected input format
   - Logs [related-docs] with GSD ID count and doc group count

3. Created src/cli-concepts.test.js:
   - 29 integration tests across 5 describe blocks
   - Module import resolution tests (3 tests)
   - findRelatedConcepts integration tests (5 tests)
   - findRelatedDocs integration tests (9 tests)
   - formatConceptsSection integration tests (8 tests)
   - Full flow integration tests (4 tests)
   - All use mock Qdrant client (no real Qdrant needed)

All 160 tests pass (40 existing + 34 related-concepts + 34 re-ranking + 34 re-ranking-concepts + 33 pattern-detection + 29 new cli-concepts).

## Verification

Verified syntax with node --check on both cli.js and related-docs.js. Ran full test suite with npm test — all 160 tests pass across 5 test files. Verified imports and concepts section wiring in cli.js via grep.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node --check src/cli.js` | 0 | ✅ pass | 120ms |
| 2 | `node --check src/related-docs.js` | 0 | ✅ pass | 100ms |
| 3 | `npm test` | 0 | ✅ pass (160/160 tests) | 325ms |

## Deviations

"None — executed exactly as planned. Step 2 (create related-docs.js) was needed and implemented; the existing findRelatedDocs in related-concepts.js has a different signature so no conflict."

## Known Issues

"None"

## Files Created/Modified

- `src/cli.js`
- `src/related-docs.js`
- `src/cli-concepts.test.js`
