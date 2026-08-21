---
id: S06
parent: M009
milestone: M009
provides:
  - (none)
requires:
  []
affects:
  []
key_files: []
key_decisions: []
patterns_established:
  - (none)
observability_surfaces:
  - none
drill_down_paths:
  []
duration: ""
verification_result: passed
completed_at: 2026-06-05T10:57:48.620Z
blocker_discovered: false
---

# S06: Fix CLI path matching

**Fixed CLI path matching by wiring rawQuery into applyRecencyBoost, exported calculateLexicalSignal to prevent MCP server crash, and removed dead import**

## What Happened

S06 addressed two issues that blocked CLI path matching and caused MCP server startup crashes:

**T01 — Three targeted edits:**
1. **src/re-ranking.js** — Added `calculateLexicalSignal` to `module.exports`. The MCP server's composite score formula imports this function, and its absence caused a startup crash.
2. **src/cli.js** (line 621) — Changed `applyRecencyBoost(rankedResults)` to `applyRecencyBoost(rankedResults, 30, query)`. Passing `days=30` and the raw query string enables the path matching feature inside `applyRecencyBoost`, which adds a +0.15 score boost when query words (3+ chars) match words in source file paths.
3. **src/gsd-qdrant-mcp/index.js** — Removed `applyRecencyBoost` from the import destructuring. The MCP server uses its own recency scoring and never calls `applyRecencyBoost`, making the import dead code.

**T02 — End-to-end verification (16 tests, all passing):**
- Export verification: calculateLexicalSignal, applyRecencyBoost, applySymbolBoost all exported as functions
- Path matching activation: +0.15 boost when query words match source paths; multi-word query match; non-matching source (only recency boost); old results outside 30-day window; short query disabled; score cap at 1.0
- Empty rawQuery safety: empty string, undefined, null, whitespace-only all produce only recency boost
- MCP server load: index.js loads without calculateLexicalSignal crash

**Key decision:** Matching results get +0.20 total (0.05 recency + 0.15 path match), not just +0.15.

## Verification

Re-verified all three fixes: (1) calculateLexicalSignal exported as function from re-ranking.js, (2) 16/16 assertions pass in src/test-s06-fix.js covering export verification, path matching activation, empty rawQuery safety, and MCP server load, (3) MCP server module loads without crash. All verification evidence from both tasks confirmed.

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

None.

## Follow-ups

None.

## Files Created/Modified

None.
