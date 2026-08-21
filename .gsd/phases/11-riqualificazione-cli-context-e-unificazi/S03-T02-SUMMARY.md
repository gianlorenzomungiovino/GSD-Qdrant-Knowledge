---
id: T02
parent: S03
milestone: M011
key_files:
  - src/re-ranking.js
  - src/re-ranking-concepts.test.js
key_decisions:
  - Each section (concepts/docs) wrapped in independent try/catch so one section's error doesn't prevent the other from rendering
  - Index-based numbering for concepts — null entries skip content but increment counter, consistent with markdown numbered lists
  - Description truncation at 120 chars (117 + '...') to keep CLI output readable
  - Fallback defaults: Concetto sconosciuto for missing name, — for missing description, N/A for missing score
duration: 
verification_result: passed
completed_at: 2026-06-06T14:05:44.313Z
blocker_discovered: false
---

# T02: Added formatConceptsSection to re-ranking.js for markdown formatting of related concepts and documentation correlation

**Added formatConceptsSection to re-ranking.js for markdown formatting of related concepts and documentation correlation**

## What Happened

Added formatConceptsSection(concepts, relatedDocs) function to src/re-ranking.js that formats related concepts and documentation as markdown sections for CLI output.

Implementation details:
1. **Concepts section** — When concepts array is non-empty, produces `\n## Concetti correlati\n\n` followed by a numbered list. Each entry shows: `1. **Concept Name** — description` with source and score on the next line. Long descriptions are truncated to 120 chars (117 + '...'). Missing fields use sensible defaults (Concetto sconosciuto for missing name, — for missing description, N/A for missing score).

2. **Documentation section** — When relatedDocs array is non-empty, produces `\n## Documentazione correlata\n\n` followed by doc groups. Each group has `### GSD IDs: M001, S01\n\n` header and a bulleted list of doc paths with descriptions. Supports multiple key names (ids, sharedIds, id for GSD IDs; docPaths, sources, paths for paths; descriptions, titles for descriptions).

3. **Error handling** — Each section wrapped in try/catch independently so a formatting error in one doesn't prevent the other from rendering. Errors logged via `[retrieval]` pattern.

4. **Graceful handling** — null/undefined/non-array inputs treated as empty arrays. Null entries in arrays are skipped (continue) but index still increments.

5. **Tests** — Created src/re-ranking-concepts.test.js with 24 tests covering: empty/null/undefined inputs, concepts formatting, single concept, missing fields, null entries, description truncation (120 chars), documentation section with GSD IDs, multiple doc groups, sharedIds key support, both sections together, section ordering, error handling, and export verification.

All 131 tests pass across 4 test files (pattern-detection.test.js: 33, related-concepts.test.js: 40, re-ranking.test.js: 34, re-ranking-concepts.test.js: 24).

## Verification

Syntax check passed. All 24 formatConceptsSection tests pass. Full test suite of 131 tests across 4 files passes — no regressions in existing pattern-detection, related-concepts, or re-ranking tests.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node --check src/re-ranking.js` | 0 | ✅ pass | 45ms |
| 2 | `npx vitest run src/re-ranking-concepts.test.js` | 0 | ✅ pass (24/24) | 264ms |
| 3 | `npx vitest run` | 0 | ✅ pass (131/131 across 4 files) | 313ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/re-ranking.js`
- `src/re-ranking-concepts.test.js`
