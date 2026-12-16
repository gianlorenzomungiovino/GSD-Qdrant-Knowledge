#!/usr/bin/env node

/**
 * GSD-QDRANT MCP Server (v2.3.2+)
 *
 * Provides MCP tools for cross-project knowledge retrieval and management.
 * Reads project root from --project argument or falls back to process.cwd().
 * Configuration is read from .mcp.json in the project directory or environment variables.
 */

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const { QdrantClient } = require('@qdrant/js-client-rest');
const path = require('path');
const fs = require('fs');

function getSiblingStem(source) {
  if (!source || typeof source !== 'string') return null;
  const normalized = source.replace(/\\/g, '/');
  const ext = path.extname(normalized);
  const dir = path.posix.dirname(normalized);
  const stem = path.posix.basename(normalized, ext);
  return { dir, stem, ext, key: `${dir}/${stem}` };
}

// ─── Argument parsing ────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {};
  // Handle quoted arguments (e.g., --project "D:\path\with spaces")
  let i = 0;
  while (i < argv.length) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      // Check if next arg is a value (not another flag)
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        let value = argv[i + 1];
        // Strip surrounding quotes if present
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }
        args[key] = value;
        i++;
      } else {
        args[key] = true;
      }
    }
    i++;
  }
  return args;
}

// ─── Configuration resolution ────────────────────────────────────────

function resolveConfig() {
  const cliArgs = parseArgs(process.argv.slice(2));
  let projectRoot = cliArgs['project'] || process.cwd();

  // Normalize Windows paths: ensure proper backslash handling
  // The --project arg may come with escaped backslashes from shell
  if (process.platform === 'win32' && projectRoot) {
    // Normalize: replace forward slashes with backslashes
    projectRoot = projectRoot.replace(/\//g, path.win32.sep);
    // Ensure it starts with a drive letter
    if (!/^[A-Z]:/i.test(projectRoot)) {
      projectRoot = path.resolve(projectRoot);
    }
  }

  // Read from .mcp.json if available
  const mcpJsonPath = path.join(projectRoot, '.mcp.json');
  let envOverrides = {};
  if (fs.existsSync(mcpJsonPath)) {
    try {
      const mcpConfig = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8'));
      const serverConfig = mcpConfig.mcpServers?.['gsd-qdrant'];
      if (serverConfig?.env) {
        envOverrides = serverConfig.env;
      }
    } catch (_) {}
  }

  return {
    projectRoot,
    qdrantUrl: process.env.QDRANT_URL || envOverrides.QDRANT_URL || 'http://localhost:6333',
    collectionName: process.env.COLLECTION_NAME || envOverrides.COLLECTION_NAME || 'gsd_memory',
    vectorName: process.env.VECTOR_NAME || envOverrides.VECTOR_NAME || 'bge-m3-1024',
    quantization: process.env.QDRANT_QUANTIZATION || envOverrides.QDRANT_QUANTIZATION || 'turbo',
    turboBits: process.env.QDRANT_TURBO_BITS || envOverrides.QDRANT_TURBO_BITS || 'bits8',
  };
}

const CONFIG = resolveConfig();

// Load re-ranking utilities
const {
  applySymbolBoost,
  calculateCompositeScore,
  calculateLexicalSignal,
  sortChunksByPosition,
  formatResultsForOutput
} = require(path.join(__dirname, '..', 're-ranking'));

// Server-side BM25 re-score helper (S02-T2, D035). Shared module — zero duplication.
const { bm25Rescore, bm25LexicalSearch } = require(path.join(__dirname, '..', 'bm25-rescore.js'));
const { isLexicalIntent } = require(path.join(__dirname, '..', 'intent-detector.js'));

// Load shared chunk-adjacency flat adapter (D014: additive export of the shared
// chunk-expander module — the SAME implementation the CLI context command uses, so
// expansion logic exists exactly once across both entry points; zero duplication).
const { expandFlatResults } = require(path.join(__dirname, '..', 'chunk-expander.js'));

// Load query cache
const { cache: queryCache } = require(path.join(__dirname, '..', 'query-cache'));

// S03 hot path serving module: promise-memoized GSDKnowledgeSync singleton,
// debounce env parser, and coalescing sync-trigger scheduler (shared-runtime.js).
const { getSharedSync, getSyncDebounceMs, createSyncTriggerScheduler } = require(path.join(__dirname, 'shared-runtime.js'));

// Read version from this package's package.json
const MCP_PKG_PATH = path.join(__dirname, 'package.json');
const SERVER_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(MCP_PKG_PATH, 'utf8')).version || '0.0.0';
  } catch (_) {
    return '0.0.0';
  }
})();

// ─── Load GSDKnowledgeSync ──────────────────────────────────────────

let GSDKnowledgeSync;
let relErr;
try {
  // Relative path FIRST: the template module is always a sibling of this
  // directory inside the package layout, and it is immune to symlink/junction
  // installs (no package-name resolution, no node_modules walk — with a global
  // folder install / npm link, Node resolves __dirname to the realpath, which
  // sits outside the node_modules tree, so require.resolve-by-name can never
  // see the package directory itself). See QDRANT-KNOWLEDGE-2.4.1-STDIO-REPORT.md.
  const templatePath = path.join(__dirname, '..', 'gsd-qdrant-template.js');
  GSDKnowledgeSync = require(templatePath).GSDKnowledgeSync;
  if (!GSDKnowledgeSync) {
    throw new Error('gsd-qdrant-template.js did not export GSDKnowledgeSync');
  }
} catch (err) {
  relErr = err;
  try {
    // Fallback for exotic layouts (bundlers, hoisted installs): resolve by
    // package name. Fragile as a primary path (see above) — last resort only.
    const resolved = require.resolve('gsd-qdrant-knowledge');
    GSDKnowledgeSync = require(resolved).GSDKnowledgeSync;
    if (!GSDKnowledgeSync) {
      throw new Error('resolved package did not export GSDKnowledgeSync');
    }
  } catch (npmErr) {
    console.error(
      'Failed to load GSDKnowledgeSync (relative and npm resolution both failed).\n' +
      'Install the main package: npm install -g gsd-qdrant-knowledge\n' +
      'relative:', relErr.message, '\nnpm:', npmErr.message
    );
    process.exit(1);
  }
}

/**
 * Create the MCP server instance
 */
function createMcpServer() {
  const server = new McpServer({
    name: 'gsd-qdrant-knowledge',
    version: SERVER_VERSION,
  });

  // ─── S03 hot path: process-level singleton + debounced sync trigger ───
  // ONE GSDKnowledgeSync per process: the ONNX pipeline singleton is memoized
  // (promise-memoized) inside shared-runtime, so calls 2+ of auto_retrieve /
  // list_projects pay NO per-call init(). The factory below is invoked at most
  // once per process and MUST await init() itself — that is the getSharedSync
  // contract (the memo holds the factory promise, not a bare constructor call).
  // On init failure getSharedSync resets the memo so a retry is possible on the
  // next call, and the error propagates to the tool handler.
  const getShared = () =>
    getSharedSync(async () => {
      const instance = new GSDKnowledgeSync({
        QDRANT_URL: CONFIG.qdrantUrl,
        COLLECTION_NAME: CONFIG.collectionName,
        QDRANT_QUANTIZATION: CONFIG.quantization,
        QDRANT_TURBO_BITS: CONFIG.turboBits,
      });
      await instance.init();
      return instance;
    });

  // Isolated sync is DEBOUNCED instead of fired after every response:
  // a burst of auto_retrieve calls coalesces into at most one sync child after
  // the idle window (GSD_QDRANT_SYNC_DEBOUNCE_MS, default 15000ms). The S01/S02
  // guards inside triggerIsolatedSync stay unchanged; fire-and-forget latency
  // semantics are unchanged (no await on the serving path).
  const syncScheduler = createSyncTriggerScheduler({
    debounceMs: getSyncDebounceMs(),
    trigger: () => getShared().then((s) => s.triggerIsolatedSync()).catch(() => {}),
  });

  // Tool: auto_retrieve
  server.tool(
    'auto_retrieve',
    'Automatically retrieve relevant cross-project context for the given task using semantic search.',
    {
      task: z.string().describe('The task or query to find relevant context for'),
      limit: z.number().optional().default(3).describe('Seed slots to return: 3 by default; larger values only WIDEN the search to more related files (min 3, effective max 6). Never reduces below 3.'),
      maxQueries: z.number().optional().default(2).describe('Maximum number of queries to attempt'),
      includeContent: z.boolean().optional().default(true).describe('Whether to include full chunk content in results (default true; the token budget caps the payload)'),
    },
    async ({ task, limit = 3, maxQueries = 2, includeContent = true }) => {
      try {
        const cacheKey = `${task}|${limit}|${includeContent}`;
        const cachedResult = queryCache.get(cacheKey);
        if (cachedResult !== undefined) {
          if (process.env.GSD_QDRANT_VERBOSE === '1') console.error(`[cache] hit: ${cacheKey} → serving from cache`);
          return { content: [{ type: 'text', text: JSON.stringify(cachedResult) }] };
        }

        // S03: shared process-level singleton — no per-call init()
        const sync = await getShared();

        const { detectIntent, buildQdrantFilter, extractKeywords } = require(path.join(__dirname, '..', 'intent-detector'));
        const t0 = Date.now();

        const intent = detectIntent(task);
        const qdrantFilter = buildQdrantFilter(intent);
        const embeddedQuery = extractKeywords(task) || task;

        console.error(`[qdrant] auto_retrieve: original_query="${task}"`);
        console.error(`[qdrant] auto_retrieve: embedding_query="${embeddedQuery}"`);

        const vector = await sync.embedText(embeddedQuery);

        const LIMIT = 30;
        const SCORE_THRESHOLD = 0.70;
        const FALLBACK_THRESHOLD = 0.48;

        let hits = [];
        try {
          const rawHits = await sync.client.query(CONFIG.collectionName, {
            query: vector,
            using: CONFIG.vectorName,
            limit: LIMIT * 2,
            with_payload: true,
            with_vector: false,
            ...(qdrantFilter ? { filter: qdrantFilter } : {}),
          });
          hits = rawHits.points;
        } catch (searchErr) {
          console.warn('[qdrant] search failed:', searchErr.message);
        }

        // Server-side BM25 re-score of the already-fetched candidates (S02-T2, D035).
        // Monotonic-additive: bm25 only ever adds a bounded +0.10 term to the composite
        // (the composite stays the final arbiter; thresholds and per-project dedup are
        // unchanged). Uses the same embeddedQuery as the dense search and the candidate
        // ids already fetched. Never throws: a missing full-text index or a failed text
        // query degrades to an empty map (bm25=0) and logs an observable skipped signal
        // to stderr (consistent with the CLI/template entry points).
        let bm25Map;
        try {
          const rescore = await bm25Rescore(sync.client, CONFIG.collectionName, hits.map(h => h.id), embeddedQuery, {
            logger: (event) => {
              if (event && event.kind === 'skipped') {
                console.error(`[qdrant] bm25 re-score skipped: ${event.reason}`);
              }
            },
          });
          bm25Map = rescore.map;
          if (!rescore.skipped) {
            console.error(`[qdrant] bm25 re-score: ${rescore.reScored} re-scored, 0 skipped`);
          }
        } catch (err) {
          bm25Map = new Map();
          console.error(`[qdrant] bm25 re-score skipped: ${err && err.message ? err.message : 'unknown error'}`);
        }

        // ── Hybrid BM25 union (S05) ──────────────────────────────────────────
        // Gated by morphological lexical intent (no hardcoded keywords): on
        // identifier-dominant queries the dense embedding is out-of-theme, so run an
        // autonomous BM25 text query WITHOUT a has_id filter to bring identifier-bearing
        // chunks into the pool. Their normalized BM25 score is high (top ones ~1.0) so
        // they pass the primary threshold; capped at QDRANT_LEXICAL_LIMIT (default 3) to
        // keep accumulated context lean. Never-throw degrade to 0.
        if (isLexicalIntent(task)) {
          const lexLimit = parseInt(process.env.QDRANT_LEXICAL_LIMIT || '3', 10);
          const denseIds = new Set(hits.map((h) => h.id));
          try {
            const lex = await bm25LexicalSearch(sync.client, CONFIG.collectionName, embeddedQuery, lexLimit, {
              logger: (event) => {
                if (event && event.kind === 'lexical-skipped') {
                  console.error(`[qdrant] bm25 lexical search skipped: ${event.reason}`);
                }
              },
            });
            if (!lex.skipped) {
              let added = 0;
              for (const lp of lex.points) {
                if (!denseIds.has(lp.id)) {
                  hits.push({ id: lp.id, payload: lp.payload, score: lp.norm });
                  added += 1;
                }
                // Carry BM25 for NEW ids only — never clobber the dense re-score contribution.
                if (!bm25Map.has(lp.id)) bm25Map.set(lp.id, lp.norm);
              }
              if (process.env.GSD_QDRANT_VERBOSE === '1') {
                console.error(`[qdrant] bm25 lexical union: +${added} identifier-bearing (lexical intent)`);
              }
            }
          } catch (err) {
            console.error(`[qdrant] bm25 lexical search skipped: ${err && err.message ? err.message : 'unknown error'}`);
          }
        }

        // Lexical rescue
        const rescuedHits = hits.map(hit => {
          if (!hit || typeof hit.score !== 'number') return hit;
          const payload = hit.payload || {};
          const signal = calculateLexicalSignal({
            score: hit.score,
            source: payload.source,
            symbolNames: payload.symbolNames,
          }, task);

          let lexicalBoost = 0;
          if (signal.symbolMultiplier > 1) lexicalBoost += 0.08;
          lexicalBoost += Math.min(signal.sourceBoost, 0.12);

          if (lexicalBoost <= 0) return hit;

          return {
            ...hit,
            score: Math.min(1.0, hit.score + lexicalBoost),
            _lexicalRescue: {
              lexicalBoost,
              matchedSymbols: signal.matchedSymbols,
              matchedSourceTokens: signal.matchedSourceTokens,
            }
          };
        });

        const totalResults = rescuedHits.length;

        if (totalResults > 0) {
          const sortedAll = [...rescuedHits].sort((a, b) => b.score - a.score);
          console.error(`[qdrant] auto_retrieve: total hits=${totalResults}, threshold=${SCORE_THRESHOLD.toFixed(2)}, fallback_threshold=${FALLBACK_THRESHOLD.toFixed(2)}`);

          const topN = sortedAll.slice(0, Math.min(10, totalResults));
          console.error(`[qdrant] auto_retrieve: top-${topN.length} raw scores:`);
          for (const h of topN) {
            console.error(`  score=${h.score.toFixed(4)} source="${h.payload?.source || '(none)'}" project="${h.payload?.project_id || '(none)'}"`);
          }

          const abovePrimary = rescuedHits.filter(h => h.score >= SCORE_THRESHOLD).length;
          const aboveFallback = rescuedHits.filter(h => h.score >= FALLBACK_THRESHOLD).length;

          if (abovePrimary === 0 && totalResults > 0) {
            console.error(`[qdrant] auto_retrieve: ⚠️ ZERO results at threshold ${SCORE_THRESHOLD.toFixed(2)} — all scores below cutoff`);
            const maxScore = sortedAll[0]?.score || 0;
            console.error(`[qdrant] auto_retrieve: highest score is ${maxScore.toFixed(4)}, gap to threshold=${(SCORE_THRESHOLD - maxScore).toFixed(4)}`);
          } else if (abovePrimary < 2 && totalResults > 0) {
            console.error(`[qdrant] auto_retrieve: ⚠️ Only ${abovePrimary} results at threshold — will retry with fallback`);
          }
        }

        let rankedHits = rescuedHits.filter(hit => hit.score >= SCORE_THRESHOLD);
        if (rankedHits.length < 2 && totalResults > 0) {
          console.error(`[qdrant] auto_retrieve: fallback: only ${rankedHits.length} results above ${SCORE_THRESHOLD.toFixed(2)}, retrying with ${FALLBACK_THRESHOLD.toFixed(2)}`);
          rankedHits = rescuedHits.filter(hit => hit.score >= FALLBACK_THRESHOLD);
          console.error(`[qdrant] auto_retrieve: after fallback (${FALLBACK_THRESHOLD.toFixed(2)}): ${rankedHits.length} results`);
        }

        rankedHits = sortChunksByPosition(rankedHits);

        // Sibling file expansion
        const seenSources = new Set(rankedHits.map(hit => `${hit.payload?.project_id || ''}::${hit.payload?.source || ''}`));
        const siblingKeys = new Map();
        for (const hit of rankedHits.slice(0, Math.min(5, rankedHits.length))) {
          const info = getSiblingStem(hit.payload?.source);
          if (!info) continue;
          const projectId = hit.payload?.project_id;
          if (!projectId) continue;
          siblingKeys.set(`${projectId}::${info.key}`, {
            projectId,
            dir: info.dir,
            stem: info.stem,
            baseScore: hit.score,
          });
        }

        for (const { projectId, dir, stem, baseScore } of siblingKeys.values()) {
          let offset = null;
          while (true) {
            const scroll = await sync.client.scroll(CONFIG.collectionName, {
              limit: 200,
              offset,
              with_payload: true,
              with_vector: false,
              filter: {
                must: [
                  { key: 'project_id', match: { value: projectId } },
                  { key: 'type', match: { value: 'code' } }
                ]
              }
            });

            for (const point of scroll.points) {
              const source = point.payload?.source;
              const info = getSiblingStem(source);
              if (!info) continue;
              if (info.dir !== dir || info.stem !== stem) continue;
              const key = `${projectId}::${source}`;
              if (seenSources.has(key)) continue;
              seenSources.add(key);
              rankedHits.push({ ...point, score: Math.max(point.score || 0, baseScore - 0.015) });
            }

            if (!scroll.next_page_offset) break;
            offset = scroll.next_page_offset;
          }
        }

        rankedHits = sortChunksByPosition(rankedHits);

        // ─── Always-on whitelist documentation (project context) ─────────
        // Whitelist docs (ROADMAP, CONTEXT, ASSESSMENT, UAT, etc.) are few
        // high-value files that explain GSD patterns. They provide project
        // context to the LLM regardless of the query topic — like a "project
        // awareness layer" that improves answer quality for ANY question.
        // We search for them using the original query and always include
        // the top results alongside code results.
        let contextDocs = [];
        try {
          const queryVector = await sync.embedText(task);
          const docHits = await sync.client.query(CONFIG.collectionName, {
            query: queryVector,
            using: CONFIG.vectorName,
            limit: 10,
            with_payload: true,
            with_vector: false,
            filter: {
              must: [
                { key: 'type', match: { value: 'doc' } },
                { key: 'kindDetail', match: { value: 'markdown' } },
              ]
            }
          });

          // Take top docs that aren't already in results
          const existingSources = new Set(rankedHits.map(h => h.payload?.source));
          for (const point of docHits.points) {
            const source = point.payload?.source;
            if (!source || existingSources.has(source)) continue;
            if (point.score >= 0.40) {
              point._projectContext = true;
              point._lexicalRescue = {
                projectContext: true,
                boostReason: 'always-on-whitelist-project-context',
              };
              rankedHits.push({ ...point, score: Math.max(point.score, 0.50) });
              existingSources.add(source);
              contextDocs.push(point);
            }
          }
        } catch (docErr) {
          console.warn('[qdrant] auto_retrieve: whitelist doc search failed:', docErr.message);
        }

        const elapsed = Date.now() - t0;
        console.error(`[qdrant] auto_retrieve: chunks=${totalResults} (threshold=${SCORE_THRESHOLD.toFixed(2)} → ${rankedHits.length} above, +${contextDocs.length} project context docs), in ${elapsed}ms`);

        const projectId = CONFIG.projectRoot.split(/[/\\]/).pop();

        const ranked = rankedHits.map(hit => {
          const payload = hit.payload || {};

          // Whitelist docs as project context bypass the composite score penalty.
          // They provide project awareness to the LLM regardless of query topic.
          // We boost their importance to ensure they survive scoring.
          if (hit._projectContext && payload.type === 'doc') {
            const baseBoost = hit.score || 0.50;
            const composite = calculateCompositeScore({
              similarity: baseBoost,
              timestamp: payload.timestamp,
              importance: Math.max(payload.importance || 1, 3), // boost for whitelist docs
              reusable: payload.reusable || false,
              projectId: payload.project_id,
              callerProjectId: projectId,
              // Use the shared bm25 Map for the doc's own point id when present (never
              // subtracts; absent/0 leaves the composite identical to pre-bump).
              bm25: bm25Map.get(hit.id) || 0,
            });
            // Ensure project context docs get a score that survives threshold
            const finalScore = Math.max(composite, baseBoost * 0.85);
            return { ...payload, score: finalScore, _projectContext: true };
          }

          const composite = calculateCompositeScore({
            similarity: hit.score,
            timestamp: payload.timestamp,
            importance: payload.importance || 1,
            reusable: payload.reusable || false,
            projectId: payload.project_id,
            callerProjectId: projectId,
            bm25: bm25Map.get(hit.id) || 0,
          });
          return { ...payload, score: composite };
        });

        // Deduplicate by project_id: keep top 2 results per project, then sort by score
        const projectGroups = new Map();
        for (const hit of ranked) {
          const pid = hit.project_id || '__unknown__';
          if (!projectGroups.has(pid)) projectGroups.set(pid, []);
          projectGroups.get(pid).push(hit);
        }
        const deduped = [];
        for (const [, hits] of projectGroups) {
          hits.sort((a, b) => b.score - a.score);
          // Monotonic widening (M001: never globally worse):
          // at the default limit (3) this is identical to the historical 2/project.
          // Only a larger agent-provided limit lets a third project file compete.
          const perProject = Math.max(2, Math.min(3, Math.ceil(limit / 2)));
          deduped.push(...hits.slice(0, perProject));
        }
        deduped.sort((a, b) => b.score - a.score);

        // Separate project context docs from regular results
        const projectContextDocs = deduped.filter(h => h._projectContext);
        const regularResults = deduped.filter(h => !h._projectContext);

        // Limit project context docs to max 2 — enough for awareness, not enough to dominate
        const MAX_CONTEXT_DOCS = 2;
        const limitedContextDocs = projectContextDocs.slice(0, MAX_CONTEXT_DOCS);

        // Sort each section independently by score
        regularResults.sort((a, b) => b.score - a.score);
        limitedContextDocs.sort((a, b) => b.score - a.score);

        // Apply section limits — seed slots follow `limit` monotonically:
        // floor = the historical 3 (never less, at any limit), cap 6.
        // The old constant silently ignored the agent's limit; the slice order
        // guarantees the old top-3 remains a prefix of any wider slice.
        const MAX_CODE_RESULTS = Math.max(3, Math.min(6, limit));
        const codeResults = regularResults.slice(0, MAX_CODE_RESULTS);
        const contextDocsSection = limitedContextDocs;

        applySymbolBoost(codeResults, task);
        applySymbolBoost(contextDocsSection, task);

        // Grow the final code section to real adjacent chunks plus head/tail AFTER final
        // slice/boost and immediately before the budget arbiter — same shared adapter and
        // identical [expansion] logger convention as the CLI entry point. Degradation is
        // visible and never fatal; docs are never expanded (adapter touches only type code).
        const expansionLogger = (event) => {
          if (process.env.GSD_QDRANT_VERBOSE === '1') {
            console.error('[expansion] ' + JSON.stringify(event));
          }
        };
        const expandedCode = await expandFlatResults(codeResults, {
          client: sync.client,
          collection: CONFIG.collectionName,
          fullFileContext: true,
          logger: expansionLogger
        });

        const { results: formattedCodeResults, trimmedInfo: codeTrimmed, totalTokens: codeTokens, coverage: codeCoverage } = formatResultsForOutput(expandedCode, { maxTokens: 4000 });
        const { results: formattedContextDocs, trimmedInfo: docTrimmed, totalTokens: docTokens } = formatResultsForOutput(contextDocsSection, { maxTokens: 2000 });

        const totalTokensAll = codeTokens + docTokens;
        console.error(`[retrieval] ${formattedCodeResults.length} code results + ${formattedContextDocs.length} context docs, ~${totalTokensAll} estimated tokens`);

        // Build structured response with clear sections
        const results = [
          ...formattedCodeResults.map(hit => ({
            type: hit.type,
            subtype: hit.subtype,
            project_id: hit.project_id,
            source: hit.source,
            summary: hit.summary,
            content: includeContent ? hit.content : null,
            tags: hit.tags,
            language: hit.language,
            reusable: hit.reusable,
            importance: hit.importance,
            relevance_score: hit.score,
            match_type: 'semantic',
            section: 'code-results',
            role: hit._gsd_adjacency === true ? (hit.role || 'adjacency') : 'found',
            chunk_index: Number.isInteger(hit.chunkIndex) ? hit.chunkIndex : null,
            total_chunks: Number.isInteger(hit.totalChunks) ? hit.totalChunks : null,
            truncated: hit.truncated === true ? true : null,
          })),
          ...formattedContextDocs.map(hit => ({
            type: hit.type,
            subtype: hit.subtype,
            project_id: hit.project_id,
            source: hit.source,
            summary: hit.summary,
            content: includeContent ? hit.content : null,
            tags: hit.tags,
            language: hit.language,
            reusable: hit.reusable,
            importance: hit.importance,
            relevance_score: hit.score,
            match_type: 'project-context',
            section: 'project-context',
          })),
        ];

        const cachePayload = {
          task,
          results,
          fileCoverage: codeCoverage,
          totalResults: formattedCodeResults.length + formattedContextDocs.length,
          codeResultsCount: formattedCodeResults.length,
          contextDocsCount: formattedContextDocs.length,
          projectId,
        };

        queryCache.set(cacheKey, cachePayload);
        if (process.env.GSD_QDRANT_VERBOSE === '1') console.error(`[cache] stored: ${cacheKey} (${cachePayload.totalResults} results: ${formattedCodeResults.length} code + ${formattedContextDocs.length} context)`);

        // S03: debounce the isolated sync trigger (M005/S01, D048/MEM155 lineage).
        // Fire-and-forget AFTER the response is built so retrieval latency stays
        // unchanged: noteRetrieval() only (re)arms an unref'd timer — no await.
        // During a burst, ZERO sync children spawn; at most one fires after the
        // idle window (GSD_QDRANT_SYNC_DEBOUNCE_MS). The child still runs detached
        // (same cross-process lock, own wall-clock ceiling) and triggerIsolatedSync
        // self-guards (no in-flight sync AND real file changes); every degradation
        // lands on stderr only, never on this stdio session.
        syncScheduler.noteRetrieval();

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(cachePayload),
            },
          ],
        };
      } catch (err) {
        console.error('auto_retrieve error:', err);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: err.message,
                results: [],
              }),
            },
          ],
        };
      }
    },
  );

  // Tool: list_projects
  server.tool(
    'list_projects',
    'List all unique project IDs that have been indexed in the knowledge base.',
    {},
    async () => {
      try {
        // S03: shared process-level singleton — no per-call init()
        const sync = await getShared();

        const scrollResult = await sync.client.scroll(CONFIG.collectionName, {
          limit: 1000,
          with_payload: ['project_id'],
        });

        const projects = new Set();
        for (const point of scrollResult.points) {
          if (point.payload && point.payload.project_id) {
            projects.add(point.payload.project_id);
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                projects: Array.from(projects),
                totalProjects: projects.size,
              }),
            },
          ],
        };
      } catch (err) {
        console.error('list_projects error:', err);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: err.message,
                projects: [],
                totalProjects: 0,
              }),
            },
          ],
        };
      }
    },
  );

  return server;
}

// Start the server
async function main() {
  const server = createMcpServer();
  const transport = new StdioServerTransport();

  await server.connect(transport);

  // Graceful shutdown
  const shutdown = () => process.exit(0);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('MCP server error:', err);
  process.exit(1);
});
