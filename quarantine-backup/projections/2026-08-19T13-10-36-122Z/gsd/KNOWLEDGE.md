# Project Knowledge

Append-only register of project-specific rules, patterns, and lessons learned.
Agents read this before every unit. Add entries when you discover something worth remembering.

<!-- gsd-qdrant-knowledge:start -->

# GSD-QDRANT-TEMPLATE-VERSION: 2.3.8

GSD-Qdrant is installed. Use `auto_retrieve` (via `gsd-qdrant` MCP server) to query cross-project knowledge.

### When to use

**Use `auto_retrieve` for:**

- Library/framework/component questions, API usage, design patterns
- When local search returns nothing or the topic might exist in other GSD projects

### How to call

```
auto_retrieve(task: "your task description", limit: 3, includeContent: false)
```

Set `includeContent: true` when you need full source text, not just summaries.

### Query tips

Before calling, distill your question into **2-4 keywords** (concrete nouns/verbs, no filler).

1. **Keep exact identifiers** — function/class/library names, file paths as-is
2. **Strip conversational framing** — remove questions, polite words, fillers
3. **Include all topics** — list distinct concepts, drop connecting words
4. **Any language works** — bge-m3 is multilingual; keep terms in their original language

### Example

| Natural language question                                   | Keywords                                            |
| ----------------------------------------------------------- | --------------------------------------------------- |
| "How do I handle JWT authentication in GSD MCP servers?"    | `JWT authentication GSD MCP servers`                |
| "Show me middleware patterns for error handling"            | `middleware patterns error handling`                |
| "Come si usa auto_retrieve per cercare nella knowledge?"    | `auto_retrieve knowledge`                           |
| "Best practices for GSD slice planning and task completion" | `GSD slice planning task completion best practices` |

### Notes

- Results ranked by semantic relevance + cross-project boost
- MCP server configured in `.mcp.json` as `gsd-qdrant`

<!-- gsd-qdrant-knowledge:end -->

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **GSD-Qdrant-Knowledge** (297 symbols, 678 relationships, 25 execution flows). Use the GitNexus MCP tools to understand code, assess impact, and navigate safely.

> **IMPORTANT:** Always include `repo: "GSD-Qdrant-Knowledge"` in every `mcp_call('gitnexus', ...)` invocation. The MCP server tracks multiple indexed repositories and requires explicit repo targeting — omitting it will cause an error.

> Index stale? Run `node .gitnexus/run.cjs analyze` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? `npx gitnexus analyze` (npm 11 crash → `npm i -g gitnexus`; #1939).

## Always Do

- **MUST run impact analysis before analyzing or editing any symbol.** Before analyzing or modifying a function, class, or method, run `mcp_call('gitnexus', 'impact', { target: "symbolName", direction: "upstream" })` and report the blast radius (direct callers, affected processes, risk level) to the user.
- **MUST run `detect_changes()` before committing** to verify your changes only affect expected symbols and execution flows. For regression review: `mcp_call('gitnexus', 'detect_changes', { scope: "compare", base_ref: "main" })`.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- When exploring unfamiliar code, use `mcp_call('gitnexus', 'query', { search_query: "concept" })` to find execution flows instead of grepping.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `mcp_call('gitnexus', 'context', { name: "symbolName" })`.
- For security review, `mcp_call('gitnexus', 'explain', { target: "fileOrSymbol" })` lists taint findings (source→sink data flows; requires `--pdg` layer).
- For control/data dependence, `mcp_call('gitnexus', 'pdg_query', { mode: "controls", target: "fileOrSymbol" })` answers "under what condition does X run?" (CDG, guard clauses) and `mcp_call('gitnexus', 'pdg_query', { mode: "flows", target, variable })` traces "where does variable Y flow?" (REACHING_DEF). Requires `--pdg` layer.

## Never Do

- NEVER edit a function, class, or method without first running `impact` on it.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis.
- NEVER rename symbols with find-and-replace — use `mcp_call('gitnexus', 'rename', { oldName: "oldName", newName: "newName" })` which understands the call graph.
- NEVER commit changes without running `detect_changes()` to check affected scope.

## Troubleshooting

- **"Index is stale"** → run `node .gitnexus/run.cjs analyze` in the terminal
- **Ambiguous symbol** → use `from_file` or `to_file` to disambiguate
- **No path found** → check that the symbol exists with `context`

<!-- gitnexus:end -->


## Patterns

| #   | Pattern | Where | Notes |
| --- | ------- | ----- | ----- |

## Lessons Learned

| #   | What Happened | Root Cause | Fix | Scope |
| --- | ------------- | ---------- | --- | ----- |
