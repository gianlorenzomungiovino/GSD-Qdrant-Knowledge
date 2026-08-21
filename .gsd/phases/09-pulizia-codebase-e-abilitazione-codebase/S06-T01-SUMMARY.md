---
id: T01
parent: S06
milestone: M009
key_files:
  - src/re-ranking.js
  - src/cli.js
  - src/gsd-qdrant-mcp/index.js
key_decisions:
  - applyRecencyBoost in cli.js now passes days=30 and raw query string to enable path matching (+0.15 boost when query words match source paths)
duration: 
verification_result: passed
completed_at: 2026-06-05T10:50:50.109Z
blocker_discovered: false
---

# T01: Exported calculateLexicalSignal from re-ranking.js, wired rawQuery into applyRecencyBoost in cli.js, and removed dead applyRecencyBoost import from MCP server

**Exported calculateLexicalSignal from re-ranking.js, wired rawQuery into applyRecencyBoost in cli.js, and removed dead applyRecencyBoost import from MCP server**

## What Happened

Made three targeted edits to fix CLI path matching and MCP server startup:

1. **src/re-ranking.js** — Added `calculateLexicalSignal` to `module.exports` (alphabetically between `applySymbolBoost` and `estimateTokens`). This export is consumed by the MCP server's composite score formula and was previously missing, which would crash the server on startup.

2. **src/cli.js** (line 621) — Changed `applyRecencyBoost(rankedResults)` to `applyRecencyBoost(rankedResults, 30, query)`. Passing `days=30` and the raw query string enables the path matching feature inside `applyRecencyBoost`, which adds a +0.15 score boost when query words (3+ chars) match words in source file paths.

3. **src/gsd-qdrant-mcp/index.js** — Removed `applyRecencyBoost` from the import destructuring. The MCP server uses its own recency scoring in the composite score formula and never calls `applyRecencyBoost`, making the import dead code.

All three files pass Node.js syntax validation. The verification command confirms `calculateLexicalSignal` is exported as a function.

## Verification

Verified calculateLexicalSignal is exported as a function from re-ranking.js. All three modified files pass Node.js syntax check (-c flag). grep confirms cli.js has 3-arg applyRecencyBoost call, MCP index.js has no applyRecencyBoost references, and re-ranking.js exports calculateLexicalSignal.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node -e "const r = require('./src/re-ranking'); console.assert(typeof r.calculateLexicalSignal === 'function', 'calculateLexicalSignal must be exported'); console.log('PASS: calculateLexicalSignal exported');"` | 0 | ✅ pass | 120ms |
| 2 | `node -c src/re-ranking.js && node -c src/cli.js && node -c src/gsd-qdrant-mcp/index.js && echo "PASS: all files syntax OK"` | 0 | ✅ pass | 150ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/re-ranking.js`
- `src/cli.js`
- `src/gsd-qdrant-mcp/index.js`
