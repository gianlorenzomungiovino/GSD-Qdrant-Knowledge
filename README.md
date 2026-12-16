# GSD-Qdrant-Knowledge

**Cross-project semantic knowledge base for AI coding agents.**

An agent that reinvents the wheel every time it switches projects? Not anymore. This tool automatically indexes `.gsd/` and source code into per-project Qdrant collections with **TurboQuant** support, then retrieves relevant context from _other projects_ — with intelligent scoring that rewards reusable content and cross-project patterns.

**And you never need to remember to search for it.** The MCP retrieval hook (`auto_retrieve`) injects relevant context before every answer, automatically. Zero manual queries. **Zero tokens wasted reinventing solutions that already exist.**

---

## How It Works

![Flow: sources → per-project Qdrant collection → agent context](docs/social-banner.png)

```
  ┌──────────────────┐
  │  .gsd/*.md       │
  │  source code     │
  │  (all projects)  │
  └──────────────────┘
            │
            │  sync / lazy delta-sync on retrieval
            ▼
  ┌──────────────────┐
  │  Qdrant          │
  │  collection      │
  │  (per-project)   │
  └──────────────────┘
            │
            │  search + re-rank
            │  (CLI context / MCP auto_retrieve)
            ▼
  ┌──────────────────┐
  │  flat search +   │
  │  hybrid lexical  │
  │  union +         │
  │  re-ranking      │
  └──────────────────┘
            │
            │  chunk adjacency expansion
            │  (found + ±3 adjacent + head/tail)
            ▼
  ┌──────────────────┐
  │  agent context   │
  │  (full chunks +  │
  │   adjacent +     │
  │   head/tail)     │
  └──────────────────┘
```

Two loops run on their own, and neither needs your attention:

- **Indexing** keeps each project's documentation and source code embedded into that project's own Qdrant collection, refreshed by a guarded lazy delta-sync on retrieval (unchanged files skipped by content hash). Code is cut at real syntactic boundaries — where a declaration or a section ends — never in the middle of a statement, and nothing is ever truncated away.
- **Retrieval** happens before every answer: a hook searches across projects, ranks what it finds, and hands the agent the _whole_ context around each match — the neighbouring pieces of the same file, plus the top and bottom of that file — trimmed by a single budget that never drops the match itself.

That is the whole user experience: ask a question, get the relevant context, never remember to search.

1. **Auto-sync** — retrieval triggers a guarded lazy delta-sync that runs only when nothing is in flight and files really changed
2. **Boundary-aware chunking** — code and documents are split where a declaration or a section ends, and every chunk records the decision it came from
3. **Boosted search + hybrid union + re-ranking** — semantic similarity plus light lexical matching, rewarded for recent files, paths the query mentions, and cross-project reuse; identifier-dominant queries additionally pull identifier-bearing chunks via the lexical-intent-gated BM25 union
4. **Adjacent-context expansion** — a match is returned together with the pieces before and after it plus the file's head and tail, then trimmed by one budget that keeps the match in full
5. **Auto-retrieve hook** — injects that context before every answer, so the agent never has to search

Implementation specifics (module names, thresholds, payload fields) live further down, in [Retrieval internals](#retrieval-internals-chunking-adjacency-budgets-correlation) — keep this section as the pitch.

## Auto-retrieve: context arrives on its own

**No other tool automatically injects cross-project context into the agent's workflow.**

The MCP hook intercepts every user request, calls `auto_retrieve()` on the MCP server, filters by relevance threshold, and injects the context into the payload. The agent sees only the result — zero overhead.

### Token savings

| What                   | Without hook                                 | With hook                                    |
| ---------------------- | -------------------------------------------- | -------------------------------------------- |
| **Who calls the tool** | The agent (via root `AGENTS.md`)              | The hook (transparent)                       |
| **Tokens in prompt**   | Input tool call + output results             | Only the user's request                      |
| **Reasoning**          | The agent reasons blindly on what exists     | The agent sees available context immediately |
| **Reliability**        | Sometimes remembers to search, sometimes not | Context is always consistent                 |

An agent without cross-project context tends to rewrite patterns that already exist. Every line of code rewritten from scratch is wasted tokens.

## Features

| Feature                          | Detail                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🗜️ **TurboQuant multi-bit**      | Qdrant 1.20 with vector quantization: **bits8** (4x) is the default, **bits4** (8x) is opt-in — 95.6% ANN recall, faster search (smaller vectors = more data in CPU cache)                                                                                                                                                                                              |
| ⚡ **Auto-retrieve hook**        | **★ Unique** — Automatic context injection before every answer. Zero manual queries, zero tokens wasted reinventing                                                                                                                                                                                                                                                     |
| 🌐 **Cross-project retrieval**   | Per-project collections with multilingual bge-m3-1024 embedding — all projects share the same knowledge base through cross-project search                                                                                                                                                                                                                               |
| 🔍 **Flat search + hybrid union + re-ranking** | Flat search(LIMIT=30) → lexical rescue pre-threshold → composite score filtering(≥0.70 / ≥0.48) → recency/path matching → lexical-intent-gated BM25 union (identifier-bearing chunks via a text query without `has_id`, capped `QDRANT_LEXICAL_LIMIT`) → token truncation; more candidates for the re-ranker, unified thresholds                                                                                                                                                                       |
| 📊 **Advanced re-ranking**       | Recency boost +0.05 (files <30 days), path matching +0.15, symbol boost ×1.2, server-side BM25 re-score +0.10 — unified composite formula `0.6×sim + 0.15×recency + 0.05×importance + boosts + 0.10×bm25` across all 3 entry points                                                                                                                                     |
| 🔗 **Doc↔Code linking**          | **★ Unique** — chunked code payloads carry `relatedDocPaths` and `relatedDocIds` computed at sync time (`buildChunkedCodePayload`, `src/gsd-qdrant-template.js`): every code chunk knows which docs belong to it, and docs know which code files cite them. Bidirectional contextual retrieval                                                                          |
| 💻 **Smart code indexing**       | bge-m3-1024 with path-first (first line = file path) and weighted header SIGNATURES:/EXPORTS:/IMPORTS: — code is indexed as agents read it                                                                                                                                                                                                                              |
| 📄 **Markdown chunking**         | Large `.md` files split at heading boundaries; overlap = guard **lines** carried only at chunk edges marked forced (default `0` = no overlap) — each chunk is a separate Qdrant point with position metadata (`split_strategy`, `end_boundary`). Zero data loss.                                                                                                        |
| 🔧 **Chunk adjacency expansion** | **★ Unique** — every hit is grown to its real neighbours: found chunk + ±3 adjacent chunks + first/last-10-lines head/tail, fetched with ONE batched `retrieve` (`expandFlatResults`, `src/chunk-expander.js`) — at both entry points (CLI `context` and MCP `auto_retrieve`) full-file windows by default; the ±3 window and head/tail slicing remain as module dials. |
| 🔄 **Auto-sync**                 | Lazy delta-sync triggered by retrieval: fires once (guarded by in-flight + structural file diff), indexes files missing from the collection and prunes collection orphans, skips unchanged files by content hash. Health check on Qdrant before sync. Zero manual configuration, no git hooks                                                                                                                                                       |
| 🎯 **Multi-collection**          | `.mcp.json` as source of truth for COLLECTION_NAME, QDRANT_URL, QDRANT_QUANTIZATION, QDRANT_TURBO_BITS. Setup with `--collection`, `--force`, CLI flags for every command.                                                                                                                                                                                              |

## Scoring (bge-m3 flat search + hybrid lexical union + re-ranking)

| Range           | Meaning                                                     |
| --------------- | ----------------------------------------------------------- |
| **0.95 – 1.0**  | Excellent match — strong vector + recency/path/symbol boost |
| **0.85 – 0.94** | Strong match — good embedding, boosting applied             |
| **0.70 – 0.84** | Relevant — useful context (primary unified threshold)       |
| **0.48 – 0.69** | Fallback — weak but potentially useful results              |
| **< 0.48**      | Ignored (below fallback threshold)                          |

Unified composite formula (all 3 entry points):

```
score = 0.6 × similarity + 0.15 × recency + 0.05 × importance + boosts + 0.10 × bm25
clamped [0, 1]
```

The re-ranking applies:

- **+0.05 recency boost** for files modified in the last 30 days
- **+0.15 path matching** when query words match the source path
- **Symbol boost ×1.2** (≈+0.2) on matches with `symbolNames` in payload
- **+0.10 server-side BM25 re-score** — candidates re-scored against the collection's full-text index on `content` (tokenizer `code`), monotonic-additive: it only ever raises the composite, never lowers it
- **Hybrid BM25 union (lexical-intent gated)** — when a query is _identifier-dominant_ (morphological detection: SCREAMING_SNAKE / snake_case / camelCase / PascalCase / dotted, no hardcoded keyword list), the dense embedding is out-of-theme, so an autonomous BM25 text query runs **without** a `has_id` filter and brings identifier-bearing chunks the dense pool missed **into** the retrieval pool (capped at `QDRANT_LEXICAL_LIMIT`, default 3, to keep accumulated context lean). These union chunks carry the **BM25 contribution only** (no dense similarity term). For semantic queries this step stays off — intra-pool re-score only, no extra latency.
- **crossProjectBoost +0.06** for results from other projects

Unified thresholds: flat search returns up to LIMIT=30 candidates (MCP `auto_retrieve`) / grouped search with LIMIT=5 × groups of 2 (CLI `context`), filters by SCORE_THRESHOLD **0.70** (primary) / FALLBACK_THRESHOLD **0.48** (fallback). Re-ranking does the final filtering.

## Retrieval internals (chunking, adjacency, budgets, correlation)

This is the implementation detail behind the pitch above — module names, payload fields, and the numbers you can grep in `src/`.

**Boundary-aware chunking** (`src/chunk-splitter.js`). Code chunks end at a true boundary: the closing brace of a top-level declaration (brace depth 0 for js/ts/jsx/css), a dedent edge in Python, `:label` sections in batch files. Documentation chunks end at ATX headings. `--chunk-max` is a ceiling, not a sliding window: the split is taken at the last real boundary before the ceiling, and only an oversized single construct is force-cut. Every chunk payload records the decision it came from — `split_strategy` (`heading` | `newline-fallback`) and `end_boundary` (`declaration` | `heading` | `forced`) — and only an edge marked `forced` may carry over up to 3 guard lines into the next chunk. `QDRANT_CHUNK_OVERLAP` / `--chunk-overlap` means exactly those guard lines; the default is `0`, i.e. no duplicated content on a clean split.

**One shared expansion module** (`src/chunk-expander.js`, entry point `expandFlatResults`). The CLI `context` command and the MCP `auto_retrieve` tool call the same adapter, so behaviour is identical on both entry points. Each found chunk is grown into its real neighbours: up to ±3 adjacent chunks addressed by computed point ids and resolved with **one batched `client.retrieve`** per query, plus the first/last 10 lines of the source file as head/tail. Adjacency records carry the same shape as hits, so positional sorting and output formatting consume them unchanged.

**Single budget arbiter** (`trimResultsByTokenBudget` in `src/re-ranking.js`). 4000 tokens for code results and 2000 for context documents, applied once after expansion. Adjacency is trimmed first and the found chunk keeps precedence, so a budget can never silently drop what you actually asked for.

**Correlation at sync time.** `buildChunkedCodePayload` (`src/gsd-qdrant-template.js`) fills `relatedDocPaths` / `relatedDocIds` on each chunk payload from the documentation index it already has — computed once during sync, stored on the point, with empty arrays when nothing matches. A code hit therefore drags the documentation that describes it, and documentation knows which code files cite it.

**Degradation never breaks retrieval.** A missing or deleted neighbour yields fewer records (logged as `expansion: partial`); a dead server returns the unexpanded hit (`expansion: failed`). The module never throws and never prints on its own — diagnostics go to the injected logger, so retrieval degrades instead of failing.

## Retrieval pipeline (detail)

```
flat search(bge-m3-1024; LIMIT=30 MCP / grouped LIMIT=5 CLI)
    → lexical rescue pre-threshold (+symbol match ×1.2)
    → composite score filtering(≥0.70 primary / ≥0.48 fallback)
    → sortChunksByPosition() (ordering by startLine)
    → sibling file expansion (.css ↔ .jsx same stem)
    → server-side BM25 re-score (+0.10, additive, never-subtractive)
    → hybrid BM25 union (lexical-intent gated: identifier-bearing chunks enter the pool via a text query without has_id; new ids carry the BM25 term only)
    → re-ranking(composite: recency + path match + symbol boost ×1.2 + bm25 re-score + crossProjectBoost)
    → chunk adjacency expansion(found chunk + ±3 adjacent chunks + head/tail, ONE batched retrieve)
    → token estimation/truncation(4000 tokens code / 2000 docs; single arbiter, found-chunk precedence, adjacency trimmed first)
```

The **lexical rescue pre-threshold** is the key step that allows files with meaningful names (`ProjectCard.jsx`, `AuthMiddleware.ts`) to survive the cutoff even when the semantic embedding alone isn't enough. Without this step, a borderline vector score (e.g. 0.41) would be eliminated before re-ranking could apply lexical boosts.

**CLI context output**: In addition to standard retrieval, the `context` command produces a structured markdown table with detected technology patterns, expanded related concepts (two-phase search), and related documentation — then prints the budgeted expansion result (found chunks plus their adjacent chunks and head/tail) as fenced content sections, so the real code context actually reaches the agent.

## CLI output example

````
**Detected patterns:** React, TypeScript

| File                                | Description     | Project         | Technique       |
| ----------------------------------- | --------------- | --------------- | --------------- |
| [src/auth/jwt.js](#src_auth_jwt_js) | JwtModule       | payment-service | code/javascript |
| [lib/auth.ts](#lib_auth_ts)         | type AuthConfig | api-gateway     | code/typescript |

## Related elements

1. **authMiddleware** — export function authMiddleware(req, res, next)
   - Source: start/src/backend/utils/authMiddleware.js

2. **useAuth** — const useAuth = () =>
   - Source: start/src/contesti/useAuth.js

### src/auth/jwt.js [chunk 2/3]
```js
function jwtSign(payload, secret) {
  // adjacent chunk of the found hit
  ...
}
```
````

## CLI

```bash
gsd-qdrant-knowledge setup                  # Setup project (minimal config + sync)
gsd-qdrant-knowledge sync                   # Manual synchronization
gsd-qdrant-knowledge context "query"        # Manual semantic search
gsd-qdrant-knowledge status                 # Show package version
gsd-qdrant-knowledge --version              # Show package version
gsd-qdrant-knowledge --help                 # Full grouped command catalog (also -h; unknown commands print it with exit 1)
```

### Common flags

| Flag              | Default                 | Description                                                                                      |
| ----------------- | ----------------------- | ------------------------------------------------------------------------------------------------ |
| `--collection`    | `gsd_memory`            | Collection name                                                                                  |
| `--qdrant-url`    | `http://localhost:6333` | Qdrant server URL                                                                                |
| `--project`       | cwd                     | Target project directory for `setup`/`uninstall`/`migrate` (config files land there)            |
| `--turbo-bits`    | `bits8`                 | TQ bits: `bits8` (default, 4x), `bits4` (opt-in, 8x)                                             |
| `--quantization`  | `turbo`                 | `turbo` or `none`                                                                                |
| `--chunk-max`     | `1500`                  | Max chars per chunk (code)                                                                       |
| `--chunk-overlap` | `0`                     | Guard **lines** carried into the next chunk at forced chunk edges only (max 3); `0` = no overlap |

Set `GSD_QDRANT_VERBOSE=1` (or pass `--verbose`) and the `context` command writes `[expansion]` diagnostic events (`partial` / `failed` chunk-adjacency degradation) to stderr.

Installation and configuration: **[SETUP.md](SETUP.md)**

## Integration

The tool exposes an **MCP server** (`gsd-qdrant-mcp`) with the `auto_retrieve` tool. It is already tested and working with **GSD/pi** and **Claude Code**, compatible with all agents following the same MCP pattern (Stdio + `.mcp.json`).

During setup, the project automatically registers the server in `.mcp.json` — no manual configuration required.

## License

This project is released under the [Apache-2.0 license](LICENSE).

You're free to reuse, adapt, and ship this tool — including in commercial or rebranded work —
as long as you keep the credits visible wherever the code is reused or shown. Attribution
travels with every copy, so forks and rebrands should still name the origin.

_GSD-Qdrant-Knowledge_ — https://github.com/gianlorenzomungiovino/GSD-Qdrant-Knowledge

---

**Useful links:** [Full setup](SETUP.md) · [Changelog](CHANGELOG.md)
