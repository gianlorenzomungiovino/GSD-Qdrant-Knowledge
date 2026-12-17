# Changelog

## 2.4.1

**Patch release: retrieval-latency and serving-stability fixes — lazy sync is now fully delegated to an isolated child process, the MCP serving hot path no longer builds the embedding pipeline per call, a killed sync child can no longer harm the MCP session, background indexing is resource-bounded while CLI sync keeps full speed, and GSD-derivative backup directories are no longer indexed.**

### Changed — Lazy sync delegated to an isolated detached child process

- **`auto_retrieve` no longer runs sync in-process**: the serving process spawns a detached child process (`src/gsd-qdrant-sync-child.js`) that performs the full sync (embedding + Qdrant writes) outside the serving event loop, so retrieval latency is unaffected by indexing work.
- **Cross-process lock**: a pid-based lock file (`.gsd/.qdrant-sync.lock`) serializes sync across processes — a second sync trigger (or a second serving instance) sees the live lock and stays a no-op; a lock whose pid is dead is treated as released, so a crashed worker never blocks the next sync.
- **Bounded sync**: the child works in bounded batches (`GSD_QDRANT_SYNC_BATCH_SIZE`), honours the budget cap by deferring the remaining work to a later trigger, and guards its own RSS (deferral when the memory ceiling is reached) — indexing work can no longer grow unbounded inside the session.
- **Debounced trigger**: sync triggers are debounced (`GSD_QDRANT_SYNC_DEBOUNCE_MS`), so a burst of retrievals fires at most one sync after the quiet window instead of a sync storm.

### Changed — Sync resource control (background path only)

- **Atomic cross-process lock**: the sync lock (`.gsd/.qdrant-sync.lock`) is now acquired with an exclusive-create flag and dead-pid reclaim — two processes can no longer both believe they hold it, and a crashed worker's lock is reclaimed automatically instead of blocking the next sync.
- **Foreground sync waits, never overlaps**: a CLI `sync`/`context` invocation polls the lock briefly and only proceeds once no live sync holds it, so a foreground sync can never pile onto an in-flight background one.
- **Background cooldown**: lazy sync triggers from the `context` path are subject to a cooldown window (`GSD_QDRANT_SYNC_COOLDOWN_MS`, default 5 minutes) — a burst of retrieval calls spawns at most one background child per window. The cooldown never suppresses crash recovery: if the last child was killed by a signal or died mid-flight leaving a stale lock (dead pid), the next trigger respawns regardless of the cooldown window — recovery, not busy-session spam. The same exception applies to the CLI `context` lazy trigger.
- **Bounded budget is background-only**: the per-sync file cap with deferral applies exclusively to the detached lazy child (`boundedSync`). The CLI foreground sync is unbounded and uncapped: it processes the entire backlog in a single pass, exactly as in 2.4.0.
- **ONNX thread cap is background-only**: the detached lazy child caps inference threads (default 2, `GSD_QDRANT_ONNX_THREADS`); CLI sync and retrieval stay on every core unless the knob is set explicitly.
- **RSS guard precedes the lock**: the child checks its memory ceiling before acquiring the lock, so a tripped guard leaves no lock file behind.

### Changed — Serving hot path

- **ONNX pipeline singleton**: the embedding pipeline is loaded once per serving process and shared across queries — no per-call pipeline construction on the retrieval hot path.
- **stdout is strictly JSON-RPC**: the MCP stdio transport owns stdout and carries only protocol frames; all logs and progress markers go to stderr (gated by `GSD_QDRANT_VERBOSE`), so any client parser sees clean framing.
- **Crash resilience**: if the sync child is killed mid-flight (e.g. SIGKILL), the MCP session stays alive, the stale lock is treated as released (its pid is dead), and the next retrieval spawns a fresh child that completes the sync.

### Added — GSD-derivative directory exclusion

- **Pattern-based `.gsd-*` pruning**: any directory whose name contains `.gsd` but is not exactly `.gsd` (e.g. `.gsd-backups`, `.gsd-archives`) is now excluded from the indexing walk. The rule is pattern-based, so future GSD-derivative variants are pruned automatically without a hardcoded list. The canonical `.gsd/` remains the only `.gsd`-named directory indexed — via the cross-project whitelist (CONTEXT, ASSESSMENT, SUMMARY, UAT, …) — so backup snapshots and diagnostic artifacts never enter the knowledge base.

### Changed — Embedding model configuration

- **Embedding model is now env-configurable**: `EMBEDDING_MODEL`, `EMBEDDING_DIMENSIONS`, and `VECTOR_NAME` override the previously hardcoded bge-m3-1024 values (defaults unchanged), and the CLI model-cache path is derived from `EMBEDDING_MODEL`. `install-model` and the sync template now read the same source, so a future model swap is a configuration change rather than a code edit.

### Security

- **cross-spawn 7.1.2**: bumped the transitive dependency (via `@modelcontextprotocol/sdk`) to resolve the critical Windows command-injection advisory; no API change.

### Notes

- No change to the Qdrant client or query behaviour: this release runs against Qdrant 1.20 exactly as the previous release did; retrieval budgets, chunking and scoring are unchanged.
- **Docs packaging**: the README flow banner (`docs/social-banner.png` / `.svg`) is now shipped in the published package (`docs` added to `files`), so the banner renders on npmjs.com and in installed READMEs.

## 2.4.0

**Major release: Qdrant 1.20 support, multi-collection targeting, markdown chunking, true-boundary chunking with chunk-adjacency retrieval, server-side BM25 re-score, CLI improvements, and instruction target moved to root `AGENTS.md`**

### Changed — Instruction target file (`knowledge-instructions.js`)

- **`setup` now writes the auto-retrieve instructions into root `AGENTS.md` instead of `.gsd/KNOWLEDGE.md`.** `.gsd/KNOWLEDGE.md` is owned and regenerated by **gsd-pi** from its memories DB: every knowledge capture re-renders it, so any external marker block written there collides with GSD's projection and gets folded/split between the markers. `AGENTS.md` is the cross-agent standard (Agentic AI Foundation / Linux Foundation, adopted by over 60k repo) and read at session start db pi, OpenAI Codex, Cursor, Gemini CLI, GitHub Copilot, Windsurf e Claude Code; gsd-pi does NOT regenerate it, so our `<!-- gsd-qdrant-knowledge:start/end -->` block stays intact and visible to **every** agent, not just GSD. This makes the tool universal and portable without a PR against gsd-pi.
- **Migration + cleanup:** `ensureKnowledgeInstructions({ cwd })` now also removes the legacy block (marked and the older unmarked `## Cross-Project Knowledge Retrieval (Qdrant)` section) from `.gsd/KNOWLEDGE.md`, so a migrated project never keeps a stale copy inside GSD's owned file. `removeKnowledgeInstructions` cleans both `AGENTS.md` and the legacy `.gsd/KNOWLEDGE.md`.
- **Marker-safe placement preserved:** the block is appended at the end of `AGENTS.md` (after user-authored conventions) and `isQdrantBlockEnclosedByOtherMarkers` + `moveQdrantBlockToEnd` repair any block that landed inside another tool's marker pair (e.g. GitNexus).
- **Indexing excludes tool blocks:** the sync doc pipeline now strips every `<!-- name:start/end -->` marker block (`stripToolMarkerBlocks`) before embedding, so neither gsd-qdrant's nor GitNexus's generic instruction text enters the vector store; user conventions in `AGENTS.md` are still indexed. `AGENTS.md` that holds only our block is skipped as a stub.
- `setup` help text and the defensive fallback now target root `AGENTS.md`.

### Changed — Auto-retrieve instruction prompt (`AGENTS.md`) rewritten

- **Purpose widened, not narrowed**: the prompt now says the server returns reusable existing code **and** its attached documentation from other projects — the tool is not only a pattern finder; it is the reuse surface for code + docs whenever a new solution is asked for.
- **The trigger moved to the implementation moment**: the first `When to use` bullet is "before implementing anything new — look first for an existing implementation or doc you can reuse/adapt", so an agent reaches for `auto_retrieve` at the point it is about to write code, not after it fails to find something.
- **Explicit anti-use boundary**: "not for files of the current project — use local search", so the block never competes with normal repo search.
- **Examples generalised**: the previous table was three project-specific pairs (`JWT authentication in GSD MCP servers`, middleware error handling, Italian query wording, GSD slice planning) that read as literal cases the tool happened to have indexed. They are replaced by intent-shaped placeholders (`<feature> implementation <file paths>`, `<component> <behavior>`, `<topic> conventions docs`) — a rule the agent can apply anywhere, not a catalogue of this repo's own content.
- **Still essential and concise**: `Query tips` (4 numbered points) collapsed into `Query rules` (2 lines: keywords + exact identifiers, and the multilingual-vs-exact-token behaviour), the call signature is one line (`auto_retrieve(task: "2-4 keywords", limit: 3)`), and the `includeContent` / `limit` contract stays stated in a single sentence. Marker-delimited and appended at the end of `AGENTS.md` — the cross-agent standard file read at session start by pi, Claude Code, Cursor, Codex, Gemini CLI, Copilot and Windsurf — unchanged.

### Fixed — Lifecycle commands honor `--project`, and `status` shows real compression ratios

- **`setup --project <path>`** now writes `.mcp.json`, `.gsd/KNOWLEDGE.md` and the MCP registration **into the target directory**. Previously the config landed in cwd while only the sync targeted the path — split-brain: MCP retrieval later indexed cwd, not `<path>`. `uninstall` and `migrate` honor `--project` too (artifacts removed from the target directory).
- **`status` quantization line** computes the compression ratio from the collection's stored `bits` value (`fp32 = 32 bits/dim → ratio = 32/bitCount`): `bits8` → 4x, `bits4` → 8x, and legacy extreme-bit collections show their real ratio instead of `N/A`. The same helper backs the creation-time log in the sync template.
- **TurboQuant bits creation guard:** collection creation now rejects any bits value other than `bits8`/`bits4` with an explicit `Unsupported TurboQuant bits value` error — previously `--turbo-bits`/env were free-form passthrough, so extreme legacy values (degraded recall, retired from the tool's docs) could silently create a degraded collection. Existing legacy collections are untouched (align path never rebuilds config).

### Qdrant client upgrade to v1.20

- **Upgraded to `@qdrant/js-client-rest` v1.20 (`^1.20.0`)** — a breaking change in the client; every query method was updated.
- **`client.search()` → `client.query()`** — the new API requires `query: <vector>, using: <vectorName>`. The `nearest: { vector: { name, vector } }` shape is silently ignored by the server, which returned arbitrary results with `score = 1.0`. `client.queryGroups()` instead takes `vector: { name, vector }` (different syntax).
- **Different return type**: `client.query()` returns `{ points: [...] }`, not a bare array.
- **`searchPointGroups()` → `queryGroups()`** — method rename for grouped retrieval (used by the CLI `context` command).
- **`client.scroll()` unchanged** — still used for chunk cleanup and project listing.
- **Breaking**: `search()` and `searchPointGroups()` no longer exist, so unmigrated code fails with `TypeError`.
- **Files updated**: `gsd-qdrant-mcp/index.js`, `gsd-qdrant-template.js`, `related-docs.js`, `related-concepts.js`, `cli.js`.

### Added — Server-side BM25 re-score on the `content` full-text index

- **New shared module `src/bm25-rescore.js`**: already-fetched retrieval candidates are re-scored against the collection's full-text index on the `content` payload field (`scoring: bm25`, tokenizer `code`) created at setup, via `client.query(collection, { query: { text }, using: 'content', filter: { must: [{ has_id: ids }] } })`.
- **Monotonic-additive**: the local composite score stays the final arbiter; BM25 only ever ADDs a bounded `+0.10 × bm25` term — it never subtracts and never changes thresholds or budgets.
- **Never-throw**: if the full-text index is absent, the text query fails, or the server errors, the helper degrades to an empty map (`bm25 = 0`) and notifies an observable `skipped` signal through the injected logger, so retrieval behaves exactly as before the bump and never loses useful results.
- **Wired identically at both entry points**: CLI `context` (`applyBm25Boost`) and the MCP `auto_retrieve` tool.
- **Hybrid BM25 union (S05, lexical-intent gated)** — on identifier-dominant queries (morphological detection in `src/intent-detector.js`: SCREAMING_SNAKE / snake_case / camelCase / PascalCase / dotted — no hardcoded keyword list), `src/bm25-rescore.js` `bm25LexicalSearch()` runs the text query WITHOUT a `has_id` filter so identifier-bearing chunks the dense embedding missed can ENTER the pool (added post-threshold, deduped, BM25 map carried for new ids only, never clobbering the dense re-score). Capped at `QDRANT_LEXICAL_LIMIT` (default 3) to keep context lean; for semantic queries the step stays off (intra-pool re-score only, no extra latency). Wired identically at CLI `context`, MCP `auto_retrieve`, and `searchWithContext`; never-throw degrade to 0.

### Multi-collection targeting with `.mcp.json` as the source of truth

- **`.mcp.json` now holds the whole configuration**: `QDRANT_URL`, `COLLECTION_NAME`, `VECTOR_NAME`, `QDRANT_QUANTIZATION`, `QDRANT_TURBO_BITS`.
- **`setup` is the default CLI command** — `gsd-qdrant-knowledge` with no arguments runs setup.
- **`--collection <name>`** — repoints `.mcp.json` to another collection without reinstalling anything; it deliberately does not sync (sync must be run explicitly).
- **`--force`** — full re-setup plus an initial sync.
- **Blocked when configuration already exists**: if `.mcp.json` is present, setup stops with guidance instead of overwriting. To repoint: `setup --collection <name>`; to re-setup: `setup --force`.
- **`sync` now reads configuration from `.mcp.json`** — `QDRANT_TURBO_BITS` and `QDRANT_QUANTIZATION` are taken from `.mcp.json` when not passed as CLI flags.
- **`status` reads `.mcp.json`** — shows CLI configuration, MCP configuration, and collection state.
- **`delete` command** — removes a collection from the Qdrant server, with confirmation.
- **`uninstall`** — removes the tool's artifacts from a project (hook, `.mcp.json`, KNOWLEDGE.md instructions).
- **One server, many collections**: every project points at its own collection through `.mcp.json`.
- **Hardcoded fallbacks**: the tool still works without `.mcp.json`, using default values.

### TurboQuant: default `bits8`, opt-in `bits4`

- **Default is `bits8`** (4x compression, 95.6% recall), selected on every setup/sync.
- **Opt-in `bits4`** (8x compression, 95.6% recall) for smaller vectors and faster search.
- **`--turbo-bits <value>`** — CLI flag to select the quantization (e.g. `--turbo-bits bits4`).
- **Compression reported correctly** in the setup/sync status (`bits8` → 4x, `bits4` → 8x).

### Lazy delta-sync on retrieval

- **Retrieval acts as the sync trigger** — `auto_retrieve` (MCP) and `context` (CLI) call `syncIfStale()`. MCP fires it **fire-and-forget after the response** (latency unchanged); CLI awaits after printing. `syncIfStale()` proceeds **only when BOTH guards pass**: no sync in flight (`_syncInProgress`) AND real file changes (`hasFileChangesSinceLastSync`). If either fails it is a no-op — a sequential burst of calls triggers at most one sync, never a sync storm.
- **Uninstall removes sync runtime state**: `uninstall` now deletes `.gsd/.qdrant-sync-state.json` and the transient `.gsd/.qdrant-sync.lock` (via `cleanupSyncRuntime()`). It refuses to delete them while a **live** sync lock is held (warns instead) so state can't be corrupted/recreated after the tool is gone. Setup rebuilds a fresh state on reinstall.
- **Setup works on non-Node repos**: the hard `package.json` exit was removed. `package.json` was never needed for indexing — project name comes from the directory basename, MCP server is the globally installed Node tool, and `walkProjectCode()` already covers non-JS languages (Python, Ruby, PHP, Go, Rust, Java, Kotlin, C#, Swift, HTML/CSS/SCSS, SQL, shell, JSON/YAML, Vue, Svelte, Astro). Missing `package.json` is now an informational line, and setup proceeds to create `.mcp.json`, `.gsd/KNOWLEDGE.md` and run the initial sync.
- **KNOWLEDGE.md section is always marker-delimited**: fresh setup no longer writes the legacy UNMARKED `## Cross-Project Knowledge Retrieval (Qdrant)` block (which carried no version/example table and could not be located by `uninstall`). Setup delegates to `knowledge-instructions.js` (HTML markers + version + example table) for create **and** update paths. `uninstall` gained a fallback that removes an existing legacy unmarked section by heading boundary (up to the next H2, preserving intro and other rules), so projects installed before markers are cleaned correctly.
- **Structural staleness probe** (`hasFileChangesSinceLastSync`) mirrors `cli sync` semantics: it detects **new** files (present locally and indexable but not in the sync-state `indexed_*` keys), **deleted** files (indexed but no longer on disk → orphan cleanup), and **modified** files (mtime after `lastSync`). It is deliberately NOT mtime-only, so brand-new files are found even when their mtime is older than `lastSync` (Windows 1-second granularity, git checkout preserving mtime, copied files). The local set is rebuilt cheaply (no content read, no embedding) and honours sync's skip rules — `LICENSE` boilerplate and sub-100-byte doc stubs are excluded — so skipped files never cause a permanent "change"/sync-storm. `syncToGsdMemory()` still skips unchanged files by content hash, so only genuinely modified files re-embed.
- **Stdout suppressed on lazy sync** (`_suppressStdout`) so MCP stdout (JSON-RPC transport) stays clean; errors still go to `console.error`.
- **Git post-commit hook retired** — the installer wrote `post-commit.bat`/`post-commit.sh`, which git never executes (git runs the extensionless `post-commit` only), so auto-sync silently no-op'd. Removed `src/hooks/*`, `installPostCommitHook()`, package `files` entries, and setup call; `uninstall` now also removes the legacy bare `post-commit`. `README.md`/`SETUP.md` updated to describe lazy delta-sync.

### CLI output UX polish

- **Box-drawing table** (`formatResultsForTable`): `┌ ┬ ┐ │ ├ ┼ ┤ └ ┴ ┘` borders; columns span the full terminal width (`avail = columns - 5`) and text is truncated ONLY when the terminal is too narrow (proportional grow/shrink, never below floors).
- **Uniform white borders + intersections** (`borderColor = ANSI.bold`); content stays colored (path cyan, project yellow, technique magenta), header labels bold cyan.
- **ANSI gated by `process.stdout.isTTY`** with `GSD_QDRANT_COLOR=always|never` override — piped/test output stays plain so `│`-border and help substring assertions keep matching.
- **`context` is TERSE by default** (table + correlated-file index only); chunk dumps are opt-in via `--show-content` (the agent gets real content through the MCP `auto_retrieve` tool).
- **Live sync progress bar** on stderr (`█` green, no `[ ]` brackets), TTY-gated, advancing **per chunk** (`onProgress` fractional value) so it no longer freezes at the last file while a big file embeds.
- **Cold-embedding warmup** in `init()`: primes bge-m3 with a dummy `embedText('warmup')` so the first `context` query embeds correctly (the first ONNX forward pass could return a zero/garbage vector → first run returned zero results).
- **Verbose gating**: noisy `[sync]` / `[cache]` logs behind `GSD_QDRANT_VERBOSE=1` so a normal run is quiet and the `\r` progress bar stays pinned.

### Cross-project indexing scope widened

- **All project `.md` outside `.gsd/` now indexed** through the doc pipeline (chunked, doc-class payloads, included in `buildDocReferenceIndex` so README/`docs/*` can anchor code hits). `walkProjectDocs` walks recursively — nested folders included; guards: `EXCLUDED_DIRS` (prunes `.gsd`, `node_modules`, `dist`…), `GSD_PROJECT_FILES` blacklist at any depth, `LICENSE.md` boilerplate and sub-100-char stubs skipped at index time.
- **Exclusions widened (S05, generated/build noise)** — no size guard (chunking handles large files; the intent is to drop _known_ huge/generated artifacts, not risk losing useful files). `EXCLUDED_DIRS` now prunes tool/build/generated dirs: `.gitnexus`, `.qdrant`, `.storage`, `out`/`out-tsc`/`.output`/`.nuxt`/`.svelte-kit`/`.astro`/`.docusaurus`/`.expo`/`.vite`/`.bun`, `.cache`/`.parcel-cache`/`.pnpm`/`.pnpm-store`/`.yarn`/`.yarn-cache`/`.npm`, `playwright-report`/`test-results`/`.nyc_output`/`.grunt`/`lib-cov`, `target`/`.gradle`/`.mvn`/`obj`/`.dart_tool`/`.terraform`/`Pods`, `__pycache__`/`.pytest_cache`/`.mypy_cache`/`.ruff_cache`/`.tox`/`.eggs`/`develop-eggs`/`downloads`/`elm-stuff`. `EXCLUDED_FILE_EXTENSIONS` adds `.map`/`.tsbuildinfo`/`.bak`/`.tmp`/`.orig`/`.rej`/`.swp`/`.swo`/`.lcov`/`.pid`. New `isExcludedFileName()` name-pattern predicate (applied in BOTH `walkProjectCode` and `walkProjectDocs`) drops `*.min.js`/`*.min.css`/`*.bundle.js`/`*.map`/`*.d.ts`/`*.generated.*`/package-manager debug logs/`.DS_Store` and all lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `composer.lock`, `Gemfile.lock`, `poetry.lock`, `uv.lock`, `mix.lock`, `deno.lock`, `npm-shrinkwrap.json`). Real source and docs are never excluded.
- **Whitelist extended with `SUMMARY.md` and `ROADMAP-ASSESSMENT.md`** (verified against the gsd-pi fork's `auto-artifact-paths.ts` inventory). `ROADMAP-ASSESSMENT` closed a real gap: the prefix-stripper leaves trailing compound suffixes intact, so reassessments written by current GSD were never indexed. Task-scoped `SUMMARY`s (`NN-MM-TT-`) are covered by the same name rule.
- **Unchanged by design:** `PLAN/VALIDATION/DISCUSSION/CONTINUE/AI-SPEC/UI-SPEC` and blocker docs (`REPLAN/REACTIVE-BLOCKER/PARALLEL-BLOCKER`) are never indexed — process theater or already re-injected by GSD per-project (D017).

### Added — Markdown chunking for documentation files

- **Semantically aware chunking**: large `.md` files are split at their headings (`#`, `##`, `###`) instead of being truncated.
- **Chunk size**: 6000 characters, 400-character overlap (later redefined — see the `--chunk-overlap` section below).
- **Each chunk is its own Qdrant point** with `parentId` pointing at the source file, plus `chunkIndex`, `totalChunks`, `startLine`, `endLine`.
- **`deleteOldChunks()` reused** to clean stale chunks before re-indexing.
- **`buildChunkedDocText()`** — embedding text for a chunk .md file carrying path, title, section, and chunk position.
- **`buildChunkedDocPayload()`** — payload with file-level plus chunk-level metadata.
- **The doc dialect is now stored as `kindDetail: 'markdown'`** — the file-level `language` field no longer exists on doc payloads. The always-on MCP doc whitelist filter follows the rename (`language` → `kindDetail` in the must-match clause), preserving the doc layer exactly as it worked in 2.3.8 — no observable behavior change.
- **`makeChunkPointId()` reused** — deterministic per-chunk ID using the same rule as code chunking.
- **Files under 6000 characters**: no chunking, indexed as a single point (backward compatible).
- **The old 8000-character truncation was removed**, replaced by full chunking with zero data loss.

### Added — `delete` command for removing a Qdrant collection

- **`gsd-qdrant-knowledge delete --collection <name>`** — asks for confirmation before deleting every point in the collection.
- **Reads the collection from `.mcp.json`** when not given explicitly.

### Added — Chunk adjacency expansion at both entry points

- **New shared module `src/chunk-expander.js`** with `expandFlatResults` as its entry point: a retrieved hit is grown into its real context — **the whole file**: every chunk of the hit's file, addressed by computed point ids and resolved with **one batched `client.retrieve`** per query, at both entry points (CLI `context` and the MCP `auto_retrieve` tool). The module keeps narrower dials — a ±3 chunk window and the first/last-10-lines head/tail slicing — as the default programmatic behaviour, which the entry points no longer use.
- **Presented context is self-describing**: every record carries its `role` (`found`/`adjacency`/`head`/`tail`), `chunk_index`/`total_chunks`, and `truncated` when the token arbiter cut its interior; a per-file `fileCoverage` states whether the WHOLE file survived. The CLI prints a `File coverage` block and `[chunk i/n]` / `(interior truncated — ask again for the rest)` headers. The agent always knows what it got and can ask for the rest — no silently missing context.
- **Wired identically at both entry points**: CLI `context` and the MCP `auto_retrieve` tool, after dedup and positional sort, before output formatting — no duplicated logic.
- **Degradation never breaks retrieval**: a missing or deleted neighbour yields fewer records (logged as `expansion: partial`), a dead server returns the unexpanded hit (`expansion: failed`). The module never throws and never prints; diagnostics go through the injected logger.
- **Files added**: `src/chunk-expander.js`; integration in `src/cli.js` and `src/gsd-qdrant-mcp/index.js`.

### Changed — Code and docs are now split at true boundaries

- **New pure module `src/chunk-splitter.js`** splits code at real syntax edges: closing brace at brace depth 0 (js/ts/jsx/css), dedent edges in Python, `:label` sections in batch files. Markdown splits at ATX heading boundaries.
- **`--chunk-max` is now a ceiling, not a sliding window**: a split is taken at the last true boundary before the ceiling; only an oversized single construct is force-cut, and that edge is marked.
- **Every chunk payload records the decision it came from**: `split_strategy` (`heading` | `newline-fallback`) and `end_boundary` (`declaration` | `heading` | `forced`), so chunk boundaries are inspectable from the payload.
- **Embedding text and the point-id rule are unchanged** — existing collections keep their addressing.

### Changed — `--chunk-overlap` / `QDRANT_CHUNK_OVERLAP` means guard lines at forced edges

- **Redefined**: the value is now a number of guard **lines** (effective maximum 3) carried into the next chunk, applied **only** at edges marked `end_boundary: forced`. Clean boundary splits carry no duplicated content.
- **Default changed from 200 characters to 0** (no redundancy by default) everywhere: `src/cli.js`, the template constructor, the doc-sync call site, and `CONFIG-REFERENCE.txt`. The flag and env names are preserved.

### Changed — Retrieval output is budgeted by a single arbiter

- **`trimResultsByTokenBudget` in `src/re-ranking.js` is the only trimmer**: 4000 tokens for code results (CLI `context`) and 2000 tokens for context docs (MCP).
- **Found-chunk precedence**: adjacency records are trimmed before the found chunk is ever considered, so a budget never silently drops the hit the agent asked for.
- **Subject-majority fill priority within the cut**: the expansion stamps how many found hits landed on each file, and the arbiter truncates the adjacency of files with FEWER found hits first — the file the query is about keeps its interior longest. Cuts are surfaced (`truncated: true`), never hidden.

### Added — Documentation ↔ code correlation computed once at sync

- **`buildChunkedCodePayload` populates `relatedDocPaths` and `relatedDocIds`** from the `docIndex` it already receives at sync time, storing the result on every chunk payload (empty arrays when nothing matches, never a throw).
- **Retrie-time guessing removed**: a code hit drags the documentation that describes it (and docs know which code files cite them) without any query-time matching pass.

### Added — Grouped `--help` / `-h` full command catalog

- **`COMMAND_REGISTRY` in `src/cli.js` is the single source of truth** for both command dispatch and the `--help` / `-h` output, which prints the grouped catalog (setup and lifecycle / indexing and search / inspection / collections) with descriptions and exits 0.
- **Unknown commands** print the offending name, point to `--help`, and exit 1.
- **Registry ↔ handler parity is asserted by a contract test**, so the catalog cannot drift from the implemented commands.

### Improved — CLI and UX

- **Cleaner setup output**: less verbose, with clear messages about what was done.
- **Unified `status`**: one command showing CLI configuration, MCP configuration, and collection state (points, vectors, distance metric, quantization, segments).
- **Configuration flags available for every command**: `--qdrant-url`, `--collection`, `--turbo-bits`, `--quantization`, `--chunk-max`, `--chunk-overlap` wherever they apply.
- **Better error messages**: each explains how to resolve the problem (e.g. "Collection changed. Run `gsd-qdrant-knowledge sync` to re-index.").
- **Quantization mismatch check moved** from every sync to setup only — the log spam is gone, and the warning is explicit when a collection's quantization differs.

### Fixed — CLI `context` command (Qdrant 1.20 + UX)

- **Qdrant 1.20 compatibility**: `searchPointGroups()` → `queryGroups()` with the `vector: { name, vector }` structure.
- **Missing imports restored**: `re-ranking.js`, `pattern-detection.js`, `related-concepts.js`, `related-docs.js` are now correctly imported in `runContext()`.
- **Grouping moved from server-side to client-side** (`group_by` in `queryGroups`) for compatibility with the current client.
- **Collection resolution**: `resolveCollectionName()` now reads `.mcp.json` → `process.env.COLLECTION_NAME` → a clear error.
- **Table alignment**: dynamic columns via `padRight()`, English headers ("Detected patterns"), correct spacing for File, Description, Project, Technique.

### Removed — Dead code cleanup

- **Removed calls to `findPackagePath` and `ensureQdrantRunning`** — functions deleted in an earlier refactor but still invoked.
- **Removed `--vector`, `--embedding-model`, `--embedding-dimensions`** — no longer needed by the current architecture.
- **Removed `qdrant-process-manager.js`** — a ghost file that was no longer used (leftover from v2.3.8).
- **Unified `.mcp.json` reading**: `readMcpConfig`, `resolveCollectionName`, `resolveQdrantUrl` replace the scattered manual reads.

### Docs — configuration reference, README, and SETUP

- **New reference file**: every environment variable, CLI flag, default value, and example in one place.
- **Sections**: Configuration variables, CLI flags, MCP environment variables, Examples, Troubleshooting.
- **SETUP.md updated** for the multi-collection workflow, `--collection`, `--force`, and quantization management.
- **README and SETUP re-derived from actual code behavior**: the feature table, the retrieval pipeline, the budgets (4000 code / 2000 docs), and the defaults were re-checked against the sources instead of patched, the "How It Works" diagram was connected end to end, and `--chunk-overlap` is documented with its guard-line semantics (default 0).
- **New anti-drift contract test `test/docs-consistency.test.js`**: asserts that every documented budget, default, and command matches the current `src/*.js`, so documentation cannot silently fall behind the code.

### Changed — MCP `auto_retrieve` returns chunk content by default

- **`includeContent` now defaults to `true`** (it was `false` in 2.3.8, where most results reached the agent as `content: null` — summaries only). The 4000/2000 token arbiter is the guardrail; set `includeContent: false` explicitly for summaries-only. The default is reflected in the tool schema, the handler default, and the knowledge-instructions help text.
- **The knowledge-instructions help text was corrected against measured behavior**: the example now matches the new default, and the old "any language works" claim is replaced by what was actually observed — bge-m3 is multilingual but short queries score on exact identifiers: pure conversational phrasing ("what do you know about the ogl library?") returns zero code results in any language. The agent must state library/symbol identifiers, not the intent sentence.

### Changed — MCP `limit` argument actually widens the search

- **Seed slots were hard-wired** (a constant 3 results, max 2 points per project) and the agent-provided `limit` never reached the output — so siblings and second/third relevant files systematically lost their slot when the lexical rescue favored another file.
- **Monotonic widening (never globally worse by construction)**: `limit` only widens — slots go from the historical 3 up to a cap of 6 (per-project cap 2→3 from `limit ≥ 5`). At the default `limit: 3` behavior is byte-identical to before, and the old top-3 remains a prefix of any wider slice; `limit` never reduces below 3.
- **The `limit` schema description states the contract honestly**: default 3, larger values only widen (effective max 6), never below 3.
- **Files**: `src/gsd-qdrant-mcp/index.js` (per-project dedupe and slice now derive from `limit`; schema description updated).

### Maintenance — dead-code cleanup and vulnerability remediation

- **Removed dead code:** `getHeaderFooter` (`src/chunk-expander.js`) was exported but never called anywhere; `calculateSourceTokenOverlapScore` (`src/re-ranking.js`) was neither exported nor referenced; the `info` ANSI helper (`src/cli.js`) was never invoked. Public API is now exactly what the entry points actually use.
- **Removed unused dependencies:** `sql.js` and `better-sqlite3` were declared in `package.json` but never imported by `src/`, `dev/`, or `test/` — that dropped a native build step and an unused supply-chain surface.
- **Version alignment:** `src/gsd-qdrant-mcp/package.json` now declares `@qdrant/js-client-rest ^1.20.0` (was `^1.19.0`, which contradicted this release's 1.20-support claim).
- **Dev-tool coverage wired:** the four dev-tool test files moved into `test/` as `test/*-dev.test.js` (`config-resolver`, `snapshot-capture`, `benchmark`, `threshold-calibration`) — they were passing but never executed by the canonical command. `npm test` is now `node --test --test-concurrency=1 "test/**/*.test.js"`: the quoted glob is matched by Node itself (no shell expansion), so it runs under cmd.exe on Windows too and covers the dev files — 224 tests including the 113 dev-tool tests (`"test/*-dev.test.js"` alone reports exactly 113). Bare unquoted globs and default discovery both skip them. `dev/` stays out of the published package (`files` whitelist); its measurement commands (`bench`, `calibrate`, `demo:live`, `demo:bench-live`, `demo:calibrate-live`) are documented in `DEVELOPMENT.md`, repo-only.
- **Security bumps:** `@modelcontextprotocol/sdk ^1.32.2` (advisories for ≤1.31.0: OAuth credentials sent to a server-chosen authorization endpoint, bearer tokens accepted for another service, unbounded request body / JSON-RPC batch), `zod ^4.6.7` (memory exhaustion validating oversized constrained collections). Root `overrides.undici ^7.30.2`: `@qdrant/js-client-rest@1.20.0` pins vulnerable `undici@7.29.1` (advisory range 7.0.0–7.30.0); the override moves it to the clean 7.30.2 within the client's declared range. 8.x was tried first and rejected — it breaks the client's request interceptor (`invalid onRequestStart method`), and downgrading the client to 1.18 would break the 1.20 API. Root `overrides.sharp ^0.35.5`: `@xenova/transformers` declares `sharp ^0.32.0`, which resolves to the vulnerable ≤0.35.5-rc.1 line (libvips/libheif/librsvg CVEs); the override pins the clean stable 0.35.5 instead of downgrading transformers to 1.4.2.

---

## 2.3.8

### Added — Always-on whitelist docs as project context layer (Opzione 4: Sezioni Separate)

- **Le docs del whitelist (ROADMAP, CONTEXT, ASSESSMENT, UAT, ecc.) vengono restituite con OGNI query**, non solo per query GSD-specifiche.
- **Risultati separati in 2 sezioni**: `Code Results (query-specific)` e `Project Context` — l'LLM vede chiaramente la differenza tra "risultati della query" e "contesto del progetto".
- **Max 2 docs come `project context`** (`_projectContext`) — limitate per non sovraccaricare l'LLM.
- **Max 3 code results** — il codice specifico per la query ha priorità.
- **Scenario reale**: query "typewriter animation" → 3 code results (Hero.jsx, LineWaves.jsx, Drawer.jsx) + 2 docs (M001-CONTEXT, ASSESSMENT) → l'LLM usa il codice per implementare, le docs per capire dove inserirlo.
- **Implementazione**: dopo la primary search, si cerca sempre le docs del whitelist con la stessa query. Le prime 2 (score ≥ 0.40) vengono aggiunte con boost di importance a 3. Le due sezioni vengono formattate separatamente.

### Fixed — Composite scoring per project context docs

- **Le docs `_projectContext` bypassano la formula composite score**: prima il composite score (`0.6×similarity + 0.15×recency + 0.05×importance`) schiacciava le docs sotto la soglia perché avevano `importance=2` e `recency=0`.
- **Ora le docs `_projectContext` ricevono `importance=3` e `finalScore = max(composite, baseBoost × 0.85)`** — garantiscono che sopravvivano al filtering.
- **Token budget separato**: code results usano `maxTokens: 4000`, project context docs usano `maxTokens: 2000` — le docs sono più corte e non sprecano token.

### Fixed — Limit applicato correttamente ai risultati (separati per sezione)

- **Prima il `limit` veniva calcolato (`final = deduped.slice(0, limit)`) ma MAI usato** — `formatResultsForOutput` riceveva `ranked` (tutti i risultati, anche 27+).
- **Ora i limiti sono separati per sezione**: max 3 code results + max 2 project context docs = max 5 total.
- **Ogni sezione viene formattata e troncata independently** — le docs non competono con il codice per i slot.

### Fixed — `.gsd/` escluso dall'indicizzazione come codice

- **`.gsd` aggiunto a `EXCLUDED_DIRS`** in `gsd-qdrant-template.js`.
- **Nessun file dentro `.gsd/` viene più indicizzato come code** — solo le .md del whitelist restano indicizzate come docs.
- **Prima**: file come `.gsd/STATE.md`, `.gsd/PROJECT.md` venivano scansionati come codice e indicizzati con chunking → rumore nei risultati.

### Added — Logging per indicizzazione dei file docs

- **Ogni doc indicizzata stampa `[sync] doc N/M: path`** — allineato al logging esistente per i code files (`[sync] file N/M: path`).
- **I file non cambiati mostrano `[sync] doc skip (unchanged): path`** — visibile quando il sync rileva hash invariato.
- **Prima**: il log mostrava solo `Found 57 documentation files to index` senza dettagli → confusione su cosa veniva indicizzato realmente.

---

## 2.3.7

### Added — Non-blocking post-commit hooks

- **Sync eseguito in background su tutti e 3 i platform**: I hook post-commit (.bat, .ps1, .sh) ora lanciano il sync in background (`start /b`, `Start-Process -WindowStyle Hidden`, `nohup & disown`) invece di bloccare il commit in attesa della risposta.
- **Endpoint health verificato**: Il controllo di raggiungibilità Qdrant usa `/health` invece del root `/`, con timeout aumentato a 2s.
- **Nessun filtro di commit**: Gli hook ora sincronizzano ad ogni commit locale, senza controllare se ci sono file `.gsd/` modificati.

### Fixed — Universal GSD file detection in walkGsd

- **Regex stripa TUTTI i prefissi consecutivi**: `/^([A-Z]*\d+[-_])+/gi` — prima `/^[A-Z]+\d+[-_]/i` stripava solo il primo prefisso, rompendosi con la nuova struttura `phases/01-01-ASSESSMENT.md`.
- **Logica whitelist-only**: Rimosso il controllo `GSD_PROJECT_FILES` blacklist da `walkGsd` (era un falso positivo che escludeva `CODEBASE.md` dalla whitelist). La blacklist rimane in `walkProjectCode` per l'indicizzazione del codice sorgente.
- **Struttura directory agnostica**: `walkGsd` ora funziona uniformemente con `milestones/M001/`, `phases/01-xxx/`, o layout flat — dipende solo dal nome base del file, non dal percorso.
- **Risultati**: espresso_scraping (milestones) → 3 file, Moro Design Store (phases) → 67 file.

### Fixed — Language filter disambiguation (C/C++/C#)

- **Pattern C/C++/C# separati correttamente**: Prima `/b(c|\.c)\b/` e `/b(c\+\+|cpp|\.cpp)\b/` potevano matchare ambigui. Ora:
  - `'c': /\bc(?!\+|#)|\.c\b/` — C puro, non C++ o C#
  - `'cpp': /(?<!\w)(c\+\+|cpp|\.cpp|\.cc)(?!\+)/` — C++ con word boundary
  - `'c#': /c#|c\#|\.cs(?![a-zA-Z_])/` — C# con lookahead negativo
- **Pattern duplicati rimossi**: `'esecuzione'` duplicato in `script`, `'librerias'` in `utility`, `'configuratione'` in `config`.
- **Termini di filtro puliti da `extractSearchTerms()`**: `c`, `c#`, `configuration`, `librerias`, `aiuto` duplicato rimossi dalla lista di rimozione.

---

## 2.3.6

### Fixed — Knowledge instructions positioned after GSD intro paragraph

- **`insertAfterIntro()` in `knowledge-instructions.js`**: le istruzioni auto-retrieve per l'agente GSD vengono inserite **subito dopo l'intro fissa** del template KNOWLEDGE.md (`"Agents read this before every unit..."`), invece di essere _appese in fondo_ al file. La funzione usa un anchor testuale fisso invece di cercare heading `##`, evitando di spezzare blocchi custom di altri tool (GitNexus ha i propri `## Always Do`, `## Never Do`, ecc.). Fallback su "prima del primo `##`" per file non generati da GSD.

### Fixed — Precise HTML-comment delimiters for Qdrant section

- **Marker HTML `<!-- gsd-qdrant-knowledge:start -->` / `end -->`**: la sezione Qdrant è ora delimitata da comment HTML espliciti invece che da heading `##` e ricerca del prossimo `##`. Questo rende **installazione, aggiornamento e rimozione** (uninstall) precisi al 100% — nessun altro contenuto del file viene toccato, anche se contiene heading `##` personalizzati da altri tool.
- **`replaceQdrantBlock()` sostituisce `replaceBetweenMarkers()`**: la vecchia funzione cercava il prossimo `##` dopo il marker, rischiando di cancellare contenuto di altri tool. La nuova cerca solo `MARKER_END`.
- **`extractVersion()` limitato al blocco Qdrant**: la versione viene letta solo dal blocco tra i marker HTML, non dall'intero file.
- **Funzione rinominata**: `insertBeforeFirstHeading()` → `insertAfterIntro()` per riflettere il comportamento reale.

---

## 2.3.5

### Fixed — Dead code cleanup

- **Rimosso `findRelatedDocs()` da `related-concepts.js`** (~80 righe): funzione completamente morta, mai chiamata. La CLI usa la versione di `related-docs.js`.
- **Rimosse esportazioni orfane**: `extractKeywords`, `deriveDescription` da `related-concepts.js` (solo uso interno); `PATTERN_DB`, `detectPatterns` da `pattern-detection.js` (solo uso interno).
- **`related-concepts.js` ridotta da 14.7kB a 11.6kB** (-21%).

### Added — CODEBASE.md embedding in Qdrant whitelist

- **CODEBASE.md, VISION.md, CHANGELOG.md aggiunti alla whitelist di embedding**: Questi file ora vengono indicizzati in Qdrant insieme ai file sorgente del progetto, fornendo all'agente contesto sul progetto (visione, struttura, storia delle modifiche) durante la ricerca semantica.
- **OVERRIDES.md esplicitamente escluso**: Il file di override non viene più incluso nella whitelist, evitando rumore nei risultati di ricerca.
- Basato sull'analisi di 781 file .md del repo gsd-pi per determinare i file più rilevanti per l'embedding.

### Added — CLI path matching activation

- **`applyRecencyBoost()` ora riceve `rawQuery` in `cli.js`**: Il percorso del file sorgente viene confrontato con i token della query originale, attivando il path matching nel re-ranking anche dal CLI interattivo.
- **`calculateLexicalSignal()` esportato da `re-ranking.js`**: Reso disponibile per prevenire il crash del server MCP quando il segnale lessicale era richiesto ma non esportato.

### Added — KNOWLEDGE.md Query Tips examples

- **Sezione Example con 4 esempi concreti**: Il template `auto_retrieve` in KNOWLEDGE.md ora include una tabella con esempi di trasformazione domanda → keywords, per aiutare l'agente a formulare query più efficaci.

### Added — Unified composite scoring

- **Formula composita centralizzata in `calculateCompositeScore()`** (`src/re-ranking.js`): `0.6×similarity + 0.15×recency + 0.05×importance + boosts`, clamped [0,1]. Tutti e 3 gli entry point (CLI, MCP, Template) unificati sulla stessa funzione.
- **Threshold unificati**: CLI e MCP usano ora `0.70` (primario) / `0.48` (fallback) invece di soglie raw diverse (CLI 0.78/0.55, MCP 0.70/0.48, Template 0.60 raw).
- **CLI filtering su composite score invece di raw cosine**: Prima, il CLI filtrava sul raw score Qdrant PRIMA dei boosts — un risultato con 0.75 raw veniva scartato anche se i boosts lo avrebbero portato a 0.90+. Ora il filtro avviene dopo il composite score.
- **crossProjectBoost ridotto da 0.12 a 0.06**: Ridotta la dominance di progetti grandi nei risultati MCP.
- **Chunking 1500/200 mantenuto**, token budget raddoppiato a **8000**, `maxCharsPerResult` aumentato a **800** (prima 500), MCP LIMIT ridotto a **15** (prima 30).
- **Template `searchWithContext` allineato**: Non usa più `score_threshold` raw di Qdrant — fetch dei candidati e scoring composito locale, come CLI e MCP.

### Added — CLI context tabella markdown + pattern detection

- **`formatResultsForTable()` in `re-ranking.js`**: Il comando `CLI context` ora produce una tabella markdown strutturata con colonne **File | Descrizione | Progetto | Tecnica** invece di JSON grezzo.
- **`pattern-detection.js` con `PATTERN_DB` centralizzato**: 10+ pattern tecnologici rilevati via regex (zero-LLM). `getTopPatterns()` aggrega e normalizza i pattern su più risultati.
- **Header pattern in evidenza** nella tabella CLI.

### Added — CLI conceptual expansion

- **`related-concepts.js` con two-phase semantic search**: Risultati primari → estrazione keyword → ricerca secondaria Qdrant → filtraggio overlap. Espansione semantica dei concetti senza chiamate LLM esterne.
- **`related-docs.js` con GSD ID extraction**: Correlazione documentazione tramite estrazione di GSD IDs (M\d{3}, S\d{2}, T\d{2}, R\d{3}, D\d{3}) dai payload Qdrant.
- **`formatConceptsSection()`**: Sezioni markdown sotto la tabella CLI, con try/catch indipendente per resilienza.

### Removed — Dead code elimination

- **Eliminato `src/stopwords.js`**: File di stopwords eliminato e dati inlineati nei 3 consumatori (query-cache.js, intent-detector.js, re-ranking.js).
- **Eliminato `src/auto-retrieve-mcp.js`**: File orfano senza referenze nel codice sorgente.
- **Eliminato `src/install-gsd-extension.js`**: File orfano senza referenze nel codice sorgente.
- **Eliminato `src/gsd-qdrant-mcp/README.md`**: File ridondante.

### Removed — Stopwords filtering removed from token extraction

- **`filterStopwords` rimosso da `extractTokens()` e `extractKeywords()`**: Solo il filtro per lunghezza del token (≥2 caratteri) è mantenuto.
- **`filterStopwords` rimosso da `normalizeQuery()`**: La funzione ora fa solo lowercase → trim → split → filtro token vuoti → join.

### Removed — Unused exports cleaned up

- **13 exports rimosse totali**: 5 da re-ranking.js, 6 da intent-detector.js, 2 da knowledge-instructions.js — tutte verificate come non usate esternamente.

### Changed — Simplified normalizeQuery()

- **`normalizeQuery()` semplificato in query-cache.js**: Rimossa costante STOPWORDS e funzione filterStopwords.

### Changed — COLLECTION_NAME ora configurabile via env var

- **`gsd-qdrant-template.js` legge `COLLECTION_NAME` da `process.env`**: Prima hardcoded a `'gsd_memory'`, ora rispetta la variabile d'ambiente con fallback.

### Fixed — package.json files array cleaned

- **Rimossi riferimenti a file eliminati**: stopwords.js, auto-retrieve-mcp.js, GSD-QDRANT-SETUP.md, src/gsd-qdrant-mcp/README.md.

---

## 2.3.4

### Fixed — Full re-index when collection already exists and is populated

- **Ripristinato l'indicizzazione completa su collection esistenti**: Quando la collection `gsd_memory` era già creata e popolata (es. da un progetto precedente), il sync non indicizzava più i file del nuovo progetto perché il controllo di esistenza della collection falliva il percorso corretto. Ora il flusso `init()` verifica correttamente se la collection esiste e prosegue con l'indicizzazione, anche se la collection è già presente nel server Qdrant.

### Removed — Obsolete test files

- **Eliminati file di test non più utilizzati**: Rimossi file di test obsoleti e duplicati che non facevano più parte del flusso di sviluppo.

### Changed — Model download moved to `npm install`

- **Download modello `bge-m3` anticipato a `npm install`**: Il modello embedding (1.1 GB) viene ora scaricato automaticamente durante l'installazione del pacchetto (`"install": "node src/install-model.js"`), invece di essere scaricato on-demand al primo `setup`. Il comando `setup` parte quindi immediatamente senza attesa di download.
- **Script di install non-bloccante**: Se il download fallisce (es. rete lenta), l'installazione del pacchetto non viene interrotta — il comando `setup` scaricherà il modello on-demand come fallback.
- **Configurazione da `.env`**: Lo script usa `EMBEDDING_MODEL` dalle variabili ambiente (default `Xenova/bge-m3`), allineato alla configurazione esistente.

## 2.3.3

### Added — TurboQuant Compression (Qdrant 1.18+)

- **Quantizzazione TurboQuant abilitata di default**: La collection `gsd_memory` ora usa TurboQuant 4-bit (TQ4) per compressione vettoriale.
- **~8x compression** vs F32 (doppia della scalar quantization), **recall ~0.92** (quasi invariata), **ricerca più veloce** (vettori più piccoli = più dati in CPU cache).
- **Funziona con qualsiasi embedding model**: TurboQuant applica una rotazione Hadamard che normalizza la distribuzione dei vettori — non serve più una distribuzione centrata come per la binary quantization.
- **Configurabile via env vars**:
  - `QDRANT_QUANTIZATION=turbo` (default) / `none` (disabilita)
  - `QDRANT_TURBO_BITS=bits4` (default, 8x) / `bits2` (16x) / `bits1_5` (24x) / `bits1` (32x)
  - `QDRANT_TURBO_ALWAYS_RAM=true` (default, keep quantized vectors in RAM)
- **Upgrade automatico**: Se una collection esistente non ha quantizzazione, il tool la ricrea con TurboQuant al prossimo sync (triggera full re-index).
- **Aggiornata documentazione SETUP.md** con nuove variabili ambiente e spiegazione TurboQuant.

### Fixed — MCP server path resolution for local/npm installs

- **Server MCP ora usa sempre `node` + percorso assoluto**: `getMcpServerCommand()` risolve il percorso con `require.resolve()` o percorsi relativi a `__dirname`, mai comandi bare nel PATH.
- **Funziona con installazione locale (npx/npm install)**: prima, il fallback usava `gsd-qdrant-mcp` come comando bare, che non esisteva quando il pacchetto era installato localmente — il server MCP non veniva trovato.
- **`-v` / `--version` funzionano in tutti i contesti**: `findFileInCliRoot()` ora cerca anche in `dirname(__dirname)` (root del pacchetto npm) e `process.cwd()`, risolvendo il crash `readFileSync(null)`.
- **Variabili TurboQuant allineate alla documentazione ufficiale Qdrant**: formato `quantization_config.turbo` con `bits` e `always_ram` (prima usava `quantization.type` con `product` + `compression` non supportati).

## 2.3.2

### Breaking — Nuova architettura di installazione (zero file copying)

- **Nessuna copia di file JavaScript nel progetto**: il tool non crea più la cartella `gsd-qdrant-knowledge/` dentro il progetto. I file runtime restano nell'installazione npm (globale o locale).
- **Setup minimale**: il comando `setup` crea SOLO tre artifact: `.mcp.json` (configurazione MCP), `.git/hooks/post-commit` (hook auto-sync), `.gsd/KNOWLEDGE.md` (istruzioni per l'agent).
- **Comandi dedicati**:
  - `gsd-qdrant-knowledge setup` — setup progetto con nuova architettura (crea config minimi, esegue sync iniziale)
  - `gsd-qdrant-knowledge migrate` — migra da v2.3.1: rimuove la vecchia cartella `gsd-qdrant-knowledge/`, pulisce `.gitignore`, suggerisce `setup`
  - `gsd-qdrant-knowledge sync` — sincronizza conoscenza (invariato)
  - `gsd-qdrant-knowledge context "<query>"` — ricerca semantica manuale (invariato)
  - `gsd-qdrant-knowledge uninstall` — rimuove artifact progetto (invariato)
- **MCP server con `--project`**: `gsd-qdrant-mcp` accetta `--project {path}` per conoscere la root del progetto. Legge configurazione da `.mcp.json` o variabili d'ambiente.
- **STATE_FILE spostato**: da `gsd-qdrant-knowledge/.qdrant-sync-state.json` a `.gsd/.qdrant-sync-state.json`.
- **Rimossi file non più usati**: `install-gsd-extension.js` (estensione GSD non più necessaria con la nuova architettura).

### Fixed

- **Token sprecati nel contesto progetto**: prima, i file JS del tool venivano copiati nel progetto e letti da GSD come parte del contesto. Ora zero file JS nel progetto → contesto pulito.
- **Duplicazione codice**: ogni progetto aveva la sua copia degli stessi file. Ora il tool è installato una volta sola (npm).

## 2.3.1

### Changed — Retrieval Threshold Calibration (bge-m3 mean pooling)

- **CLI thresholds**: `SCORE_THRESHOLD` a **0.78**, `FALLBACK_THRESHOLD` a **0.55**. Soglie più strette per il CLI che è usato in modo interattivo e beneficia di maggiore precisione.
- **MCP thresholds**: primary threshold a **0.70**, fallback a **0.48**. Leggermente più aperte del CLI perché l'agent può tollerare un po' più rumore e filtrare dopo con il re-ranking.

### Added — Chunk Positional Ordering (`sortChunksByPosition`)

- **Ordinamento chunks per posizione nel file sorgente**: I multi-chunk files ora vengono restituiti in ordine sequenziale corretto (linea crescente) invece che ordinati solo per score Qdrant, che poteva presentare codice invertito all'agente.
- Implementato come funzione runtime `sortChunksByPosition()` applicata **prima** del re-ranking e token trimming — zero modifiche allo schema Qdrant o al pipeline di chunking.
- Sfrutta i payload esistenti: `_parent_file` (raggruppamento), `startLine` (ordinamento primario), `chunkIndex` (tiebreaker). Preserva l'ordine score-based tra file diversi.
- Applicato in entrambi gli entry-point: `src/cli.js` e `src/gsd-qdrant-mcp/index.js`.

### Fixed — Lexical Rescue Pre-Threshold & Improved Tokenization

- **Lexical rescue pre-threshold nel server MCP**: prima della soglia di cutoff, i risultati con forte segnale lessicale (`symbolNames`, basename del file) ricevono un boost (+0.08 per symbol match ×1.5, +0.08–+0.12 per source path overlap). Questo evita che chunk come `ProjectCard.jsx` vengano eliminati dal threshold quando il punteggio semantico è borderline (es. 0.41 → 0.49 con rescue), permettendo al re-ranking finale di lavorarci sopra.
- **Token extraction migliorata**: `extractTokens()` ora split su CamelCase (`ProjectCard` → `project`, `card`), su `/`, `.`, `_`. Le query nominali corte come `"react card"` generano token semantici precisi invece di una stringa unica e troppo generica.
- **Source path boosting nel re-ranking**: nuova funzione `sourceToTokens()` + `calculateSourceTokenOverlapScore()`. Il basename del file (`ProjectCard.jsx`) viene tokenizzato e confrontato con i token della query: match parziale → +0.08/token, match completo su tutti i token → +0.20 flat.
- **`calculateLexicalSignal()`**: helper unificato che espone il segnale lessicale (symbol multiplier, source boost, matched counts) per uso sia nel pre-threshold rescue che nel re-ranking finale — single source of truth.

### Fixed — M006 Dead Branch Cleanup

- Rimossa directory `.gsd/milestones/M006/` (branch mai applicato).
- Puliti riferimenti a M006 da `.gsd/STATE.md` e `.gsd/PROJECT.md`.
- Eliminato file di test temporaneo `test-retrieval.js` dalla root del progetto.

## 2.3.0

### Changed — Embedding Model

- **bge-m3 sostituisce codebert-base**: Xenova/bge-m3 (1024 dim, multilingue 100+ lingue) è ora il modello embedding di default in tutti i file. Sostituisce `Xenova/codebert-base` che era specializzato solo per inglese e performava male su query non-English.
- **VECTOR_NAME** aggiornato da `codebert-768` a `bge-m3-1024` in index.js, cli.js (×2), gsd-qdrant-mcp/index.js, setup-from-templates.js, .mcp.json e template files.
- **EMBEDDING_DIMENSIONS** aggiornato da 768 a 1024.

### Changed — Search Architecture

- **Flat search + re-ranking sostituiscono searchPointGroups**: Flat search con LIMIT=30 (prima 5) dà al re-ranker più candidati da filtrare. Soglie abbassate: SCORE_THRESHOLD=0.7 (era 0.85), FALLBACK_THRESHOLD=0.55 (era 0.75).
- **Type hint → soft boost**: I type filter (config/example/template) ora vanno in `should` con mapping "type"→payload="code", non più in `must`. Risultati con tipo diverso possono apparire se semanticamente pertinenti.

### Added — Re-ranking Module (`src/re-ranking.js`)

- **Recency boost** +0.05 per file modificati negli ultimi 30 giorni (configurabile).
- **Path matching** +0.15 quando parole della query corrispondono al percorso sorgente del file.
- **Token estimation** (~4 chars/token) e **truncation** a ~4000 token totali, 500 char per risultato.

### Added — Query Cache (`src/query-cache.js`)

- Cache in memoria con TTL 5min, LRU eviction max 100 entry, sweep background ogni 60s.
- **normalizeQuery()**: lowercase + split + stopword filter (EN ~60 + IT ~75 termini).
- **applySymbolBoost()**: estrae token significativi e moltiplica score ×1.5 per match esatto su symbolNames.

### Added — Code Indexing Optimizations

- **Path-first embedding** in `buildCodeText` (index.js): percorso file grezzo come prima linea → massimo peso posizionale bge-m3.
- **Weighted header** in template: signatures/exports/imports pre-pendati con prefisso SIGNATURES:/EXPORTS:/IMPORTS:.

### Fixed — Tests

- `intent-detector.test.js`: 4 test aggiornati per nuova logica type hint → should soft boost (prima hard filter must).
- `query-cache.test.js`: cache key format aggiornato a `task|limit` (rimossa includeContent dal formato chiave).

## 2.2.2

### Fixed

- **Setup hanging dopo completamento (rimanente)**: Il fix di 2.2.1 applicava `process.exit(0)` solo a `setup-from-templates.js`, ma il CLI principale (`src/cli.js`) in `bootstrapProject()` non chiamava più `process.exit()` dopo `console.log('\n✅ Ready')`. Node.js manteneva il processo vivo perché il client Qdrant tiene connessioni TCP keep-alive aperte. Aggiunto `process.exit(0)` in `cli.js` e `.then(() => process.exit(0))` in `sync-knowledge.js`.

## 2.2.1

### Fixed

- **Uninstall cancellava tutti i punti della collection, non solo quelli del progetto corrente**: Il parametro `scroll_filter` passato a `/points/scroll` era ignorato da Qdrant (il parametro corretto è `filter`). Senza filtro server-side, lo scroll restituiva **tutti** i punti della collection e l'uninstall cancellava anche i dati di altri progetti. Sostituito `scroll_filter` con `filter` in tutti e tre i metodi: `deleteAllProjectPoints()`, `deleteMissingPoints()`, `deleteStaleProjectPoints()`.
- **Aggiunto cleanup Qdrant durante uninstall**: Il comando `gsd-qdrant-knowledge uninstall` ora cancella esplicitamente tutti i punti Qdrant del progetto prima di rimuovere gli artifact locali. In precedenza l'uninstall non toccava affatto la collection, lasciando dati orfani che potevano essere cancellati in modo errato dai successivi sync.
- **Setup hanging dopo completamento**: `setup-from-templates.js` non chiamava più `process.exit()` dopo il completamento asincrono, causando un terminale apparentemente bloccato. Aggiunto `.then(() => process.exit(0))` per uscita pulita.

## 2.2.0

### Added

- **QDrant health check before sync**: Bootstrap now runs `ensureQdrantRunning()` which hits `/healthz` before attempting sync. Provides clear error message with Docker command if QDrant is not available, and accepts `QDRANT_URL` environment variable override.
- **Environment propagation during sync**: `spawnSync` for the sync script now passes `env: { ...process.env }` instead of inheriting implicitly, ensuring `QDRANT_URL` and `COLLECTION_NAME` are available to the sync process.
- **Hybrid search documentation**: README.md and GSD-QDRANT-SETUP.md updated with Docker setup instructions, standalone QDrant installation, and hybrid search explanation (vector cosine + lexical TF-lite, weighted fusion).
- **QDrant v1.17.1 compatibility**: M002 roadmap updated for Qdrant client v1.17.1, with new S03 documentation slice.
- **Pre-publish checklist cleanup**: Removed step 11 (publish command) from checklist — publish is now a manual action the user runs separately.

### Changed

- **M002 roadmap restructured**: Hybrid search approach changed from C→A, with updated slice plans and new S03 documentation slice.

### Removed

- **Embedded QDrant experiment**: `src/embedded-qdrant.js` and `scripts/qdrant-cli.js` were created and then removed during the branch exploration. The final approach keeps Docker-based QDrant as the only deployment option.

## 2.1.9

### Fixed

- **Document embedding title missing**: `buildDocPayload` now includes a `title` field so that `buildDocText` can inject the document title into the embedding text. Previously only `.summary` existed but `.title` was expected, causing document titles to be omitted from vectors — weakening semantic search quality for docs.

### Removed

- **Dead code cleanup**: Removed orphaned and unused methods from `GSDKnowledgeSync`:non hffff
  - `findRelevantDocsForSnippet` (buggy: iterated `docIndex.allDocs` on an array, never called)
  - `buildSnippetText` (never called)
  - `indexFile` (never called, also referenced undefined `metadata`)
  - Duplicate `buildDocText` definition (was silently overwritten by the later one)
- **Orphaned file**: Removed `src/knowledge-sharing.js` — zero importers across the entire codebase.

## 2.1.8

### Fixed

- **KNOWLEDGE.md created during setup**: `setup-from-templates.js` now calls `ensureKnowledgeInstructions()` to create `.gsd/KNOWLEDGE.md` during setup. Previously this was only done in the CLI `bootstrapProject()`, so direct usage of `setup-from-templates.js` left KNOWLEDGE.md missing — breaking auto-retrieve.

## 2.1.7

### Fixed

- **Empty collection re-index**: When the Qdrant collection was deleted and recreated, the sync state file still had hashes from the previous indexing, causing "Updated 0" even though the collection was empty. Now checks if the collection has 0 points before syncing and resets the sync state to force a full re-index of all files.

## 2.1.5

### Changed

- **Writes to KNOWLEDGE.md instead of AGENTS.md**: The GSD (pi) CLI does not inject AGENTS.md into the system prompt — it only discovers it for `discover_configs`. KNOWLEDGE.md is actually injected. Bootstrap now writes the Qdrant auto-retrieve instructions to `.gsd/KNOWLEDGE.md` (project-level) with marker-based dedup, same as the previous AGENTS.md approach. Uninstall removes only the Qdrant section from KNOWLEDGE.md. AGENTS.md is no longer used.

## 2.1.4

### Changed

- **AGENTS.md path corrected**: Moved from `.gsd/agent/AGENTS.md` to project root `AGENTS.md`. The GSD (pi) CLI loads `AGENTS.md` from the project root (Codex convention at `<projectRoot>/AGENTS.md`), not from `.gsd/agent/`. Bootstrap now auto-migrates existing files from the old path to the new one. Uninstall cleans up both paths.

### Changed

- **Project-local instructions**: AGENTS.md moved from global `~/.gsd/agent/AGENTS.md` to project-local `<cwd>/.gsd/agent/AGENTS.md`, so instructions only load when GSD/pi runs inside the specific project that has Qdrant installed.
- **Uninstall cleanup**: CLI `uninstall` now removes Qdrant section from AGENTS.md (marker-based partial removal, preserving other content).
- **CLAUDE.md support disabled**: CLAUDE.md writing is commented and gated behind `// FUTURE` markers — will be activated when proper Claude Code detection is implemented.

## 2.1.2

### Fixed

- **Windows HOME env var missing**: Added `process.env.USERPROFILE` fallback when `HOME` is not set on Windows (which happens in some configurations). Without this, the GSD home directory path resolved as `.gsd` (relative) instead of `C:\Users\<user>\.gsd`, breaking AGENTS.md creation during bootstrap.

## 2.1.1

### Changed

- **Explicit auto_retrieve call rules**: Replaced passive "when to use" instructions in AGENTS.md with explicit "always call" rules for library/framework/component/technology questions, and a fallback rule when local search returns no relevant results.

## 2.1.0

### Added

- **Tarball integration test**: Pre-publish checklist includes sandbox installation, CLI version check, bootstrap verification, MCP server startup, `auto_retrieve` tool execution with cross-project results, and uninstall cleanup — all verified passing.

## 2.0.9

### Fixed

- **MCP path resolution for global installs**: Added `getMcpServerPath()` that resolves the MCP server path via three fallbacks: local `node_modules` → global npm root (`npm root -g`) → relative dev paths. Previously `ensureToolMcpConfig()` and `ensureRootMcpRegistration()` hardcoded `./node_modules/gsd-qdrant-knowledge/...` which failed when the package was installed globally. Also fixed `getGlobalNodeModulesPath()` to use `{ shell: true }` in `spawnSync` for Windows `npm.cmd` compatibility.

## 2.0.8

### Fixed

- **MCP server loading in npm-installed scenario**: The MCP server now uses `require.resolve('gsd-qdrant-knowledge')` for proper npm module resolution, with a relative path fallback for local development. Previously it only tried hardcoded `../..` / `../` paths which failed when both packages were installed globally as separate npm packages.
- **Dependency version alignment**: Aligned `zod` (^4.3.6) and `@modelcontextprotocol/sdk` (^1.29.0) versions between the main package and the MCP server sub-package.
- **MCP server standalone publishability**: Added `bin` field and `peerDependencies` to `src/gsd-qdrant-mcp/package.json` so it can be published and consumed as a standalone npm package.

### Updated

- `src/gsd-qdrant-mcp/README.md` — corrected tool name (`auto_retrieve` instead of `retrieve_context`), updated dependency versions, added peer dependency documentation.

## 2.0.7

### Changed

- Il bootstrap non crea più `gsd-qdrant-knowledge/agent/extensions/gsd/index.js`.
- Gli asset runtime del tool restano dentro `gsd-qdrant-knowledge/` con struttura più corta.
- La registrazione MCP avviene tramite `.mcp.json` nella root del progetto, senza scrivere dentro `.gsd/`.
- Il retrieval MCP favorisce risultati cross-project e contenuti `reusable`, senza escludere il progetto corrente.

### Added

- Comando `gsd-qdrant-knowledge uninstall` per rimuovere gli artifact del tool dal progetto.
- File `gsd-qdrant-knowledge/mcp.json` come stato/config locale del tool.

### Fixed

- GSD ora può scoprire il server MCP del tool tramite `.mcp.json` in root.
- Allineata la documentazione esterna (`README.md`, `GSD-QDRANT-SETUP.md`) al flusso reale.

## 2.0.6

### Fixed

- **GSD extension index.js not created**: The CLI now creates the `gsd-qdrant-knowledge/agent/extensions/gsd/index.js` file when initializing a new project. This file is required for the auto-retrieve MCP hook to be properly loaded.

## 2.0.5

### Fixed

- **MCP server not included in npm package**: Updated `package.json` files section to include the entire `src/gsd-qdrant-mcp/` directory instead of just `index.js`. Removed invalid reference to non-existent `node_modules/gsd-qdrant-knowledge/` path.

## 2.0.2

### Fixed

- **Dependency installation in wrong directory**: The CLI was using the string `'project root'` instead of the actual `PROJECT_ROOT` path for `npm install`, causing installation failures.
- **Windows shell compatibility**: Added `shell: true` to `spawnSync` calls - required for CMD executables (like `npm.cmd`) on Windows. Exit codes were always `null` without this.
- **Obsolete log messages**: Fixed `install-gsd-extension.js` to only print "Created" messages when files are actually being created for the first time, not on every run.

## 2.0.0

### Added

- **Auto-retrieve MCP Hook**: Estensione GSD che abilita il retrieving automatico del contesto cross-project prima di ogni risposta.
- **MCP SDK integration**: Il server MCP `gsd-qdrant` ora utilizza `@modelcontextprotocol/sdk` per una comunicazione più robusta con GSD.
- **Installazione automatica dell'estensione GSD**: Quando il CLI viene eseguito per la prima volta, installa automaticamente l'estensione GSD che abilita il retrieving automatico.
