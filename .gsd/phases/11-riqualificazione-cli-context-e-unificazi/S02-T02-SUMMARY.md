---
id: T02
parent: S02
milestone: M011
key_files:
  - src/re-ranking.js
key_decisions:
  - Used try/catch around each section (header, table, footers) for non-fatal error handling so partial output is still produced
  - File column uses markdown link anchors for potential future navigation support
  - Pattern labels support both string arrays and {label, count} objects from getTopPatterns for flexibility
duration: 
verification_result: passed
completed_at: 2026-06-06T13:27:04.656Z
blocker_discovered: false
---

# T02: Added formatResultsForTable function to re-ranking.js producing markdown table with File|Descrizione|Progetto|Tecnica columns, pattern header, and content footers

**Added formatResultsForTable function to re-ranking.js producing markdown table with File|Descrizione|Progetto|Tecnica columns, pattern header, and content footers**

## What Happened

Added the formatResultsForTable(rankedResults, topPatterns) function to src/re-ranking.js. The function returns { header, table, footers }:

1. **Header**: Extracts pattern labels from topPatterns.categories and renders them in bold (e.g. '**Pattern rilevati:** React, Vite'). Handles missing/null patterns gracefully.

2. **Table**: Markdown table with columns File | Descrizione | Progetto | Tecnica. File uses source path as a markdown link anchor, Descrizione truncates summary to ~80 chars, Progetto shows project_id or '—', Tecnica combines type/language (e.g. 'code/TypeScript'). Handles null results with placeholder rows.

3. **Footers**: For each result, adds a '### File' heading with content truncated to ~200 chars.

All three sections use try/catch for non-fatal error handling. The existing formatResultsForOutput function is untouched. The function is exported from re-ranking.js.

Edge cases verified: null results, empty patterns, missing fields, long summaries (80 char truncation), long content (200 char truncation).

## Verification

Verified formatResultsForTable produces valid markdown table with 2 results, pattern header shows detected patterns in bold, content footers render correctly. All edge cases pass: null results, empty patterns, missing fields, truncation at 80 chars for summary and 200 chars for content. Existing formatResultsForOutput and other exports remain intact.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node -e "const {formatResultsForTable} = require('./src/re-ranking'); const results = [{source:'src/cli.js',summary:'CLI principale',project_id:'test',type:'code',language:'javascript',content:'main entry point',score:0.85},{source:'docs/README.md',summary:'Documentazione progetto',project_id:'test',type:'doc',language:'markdown',content:'project readme',score:0.72}]; const patterns = {categories:{framework:['React'],tooling:['Vite']}}; const output = formatResultsForTable(results, patterns); console.log(output.header + output.table + output.footers);"` | 0 | ✅ pass | 42ms |
| 2 | `node edge case tests (null results, empty patterns, missing fields, truncation)` | 0 | ✅ pass | 35ms |
| 3 | `node --check src/re-ranking.js` | 0 | ✅ pass | 14ms |
| 4 | `node -e "verify existing exports (formatResultsForOutput, applyRecencyBoost) still work"` | 0 | ✅ pass | 28ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `src/re-ranking.js`
