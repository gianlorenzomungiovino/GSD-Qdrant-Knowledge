---
id: T01
parent: S03
milestone: M011
key_files:
  - src/related-concepts.js
  - src/related-concepts.test.js
key_decisions:
  - Two-phase search pattern: extract keywords from primary results → secondary Qdrant search → overlap filtering
  - Description derivation priority: summary > content[:100] > basename
  - Mock client uses callable pipeline function matching real GSDKnowledgeSync interface
  - Observability log format: [related-concepts] keywords → secondary → filtered pipeline
duration: 
verification_result: passed
completed_at: 2026-06-06T14:01:17.938Z
blocker_discovered: false
---

# T01: Created related-concepts module with keyword extraction and secondary Qdrant search

**Created related-concepts module with keyword extraction and secondary Qdrant search**

## What Happened

Created src/related-concepts.js module with three exported functions:\n\n1. **extractKeywords(results)** — Extracts unique keywords from ranked search results by combining:\n   - Source paths (split on `/`, `\\`, `.`, `-`, filter tokens ≥ 3 chars)\n   - Summary text (split on spaces, filter tokens ≥ 3 chars)\n   - symbolNames (joined with spaces)\n   - Tags (joined with spaces)\n   - Deduplicates across all fields and limits to top 20 keywords\n\n2. **findRelatedConcepts(client, collectionName, query, rankedResults, options)** — Performs secondary Qdrant search:\n   - Uses extractKeywords to build keyword query\n   - Embeds keywords via client.pipeline or generatePlaceholderEmbedding fallback\n   - Searches with configurable vectorName, limit (default 15), threshold (default 0.50)\n   - Filters out results overlapping with primary ranked results (by source/path)\n   - Returns top 5 related concepts as {name, description, source, score}\n   - Description derived from: summary > first 100 chars of content > source basename\n\n3. **findRelatedDocs(client, collectionName, source, payload, options)** — Finds related documentation:\n   - Extracts GSD IDs from payload.relatedDocIds, source path, and content\n   - Searches for docs with shared GSD IDs\n   - Returns top N docs as {source, title, sharedIds, score}\n\n4. **deriveDescription(payload)** — Priority: summary > content[:100] > basename\n\nObservability: Logs [related-concepts] with keyword count → secondary count → filtered count pipeline. Logs [related-docs] with GSD ID count and doc count. Logs [retrieval] on errors.\n\nCreated src/related-concepts.test.js with 40 tests covering:\n- extractKeywords: null/undefined/empty inputs, path/summary/symbolNames/tags extraction, short token filtering, deduplication, top-20 limit, Windows path splitting, non-object entries\n- deriveDescription: summary > content > basename priority, empty/missing fields\n- findRelatedConcepts: empty results, overlap filtering, top-5 limit, threshold filtering, Qdrant error handling, description derivation, type/language/project_id inclusion, vectorName option\n- findRelatedDocs: no GSD IDs, GSD ID extraction from payload/path/content, shared ID filtering, top-N limit, error handling, result structure

## Verification

Syntax check passed. All 40 related-concepts tests pass. All 107 tests across 3 test files pass (existing pattern-detection.test.js and re-ranking.test.js unaffected).

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node --check src/related-concepts.js && node --check src/related-concepts.test.js` | 0 | ✅ pass | 45ms |
| 2 | `npx vitest run src/related-concepts.test.js` | 0 | ✅ pass (40/40) | 270ms |
| 3 | `npx vitest run` | 0 | ✅ pass (107/107 across 3 files) | 300ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/related-concepts.js`
- `src/related-concepts.test.js`
