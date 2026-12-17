#!/usr/bin/env node

const { QdrantClient } = require('@qdrant/js-client-rest');
const { promises: fs, existsSync } = require('fs');
const { join, basename, extname, relative, dirname, resolve } = require('path');
const crypto = require('crypto');
const childProcess = require('node:child_process');
const { calculateCompositeScore } = require('./re-ranking');
const { bm25Rescore, bm25LexicalSearch } = require('./bm25-rescore');
const { isLexicalIntent } = require('./intent-detector');
// Boundary-true splitting lives in the pure module src/chunk-splitter.js (S02-T3, D012).
const { splitCodeContent, splitMarkdownContent } = require('./chunk-splitter');

const QDRANT_URL = process.env.QDRANT_URL || 'http://localhost:6333';

// Transitive connection errors: an idle keep-alive socket to localhost can be reset
// (ECONNRESET) by the Qdrant server / WSL port forwarder, surfacing as a generic
// "fetch failed". These are transport-level, not semantic — safe to retry. Server-side
// errors (Bad Request, 4xx/5xx) are NOT transient and must propagate untouched.
function isTransientConnectionError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  const code = String((err.cause && err.cause.code) || err.code || '');
  return msg === 'fetch failed'
    || code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ENOTFOUND'
    || msg === 'socket hang up';
}

const RETRY_BACKOFF_MS = [250, 500, 1000];

// Per-file sync diagnostics are gated behind GSD_QDRANT_VERBOSE so a normal sync
// stays quiet and the progress bar updates cleanly at the bottom (the `[sync]` lines
// used to interleave with the \r bar and scatter it).
function verboseSync(msg) {
  if (process.env.GSD_QDRANT_VERBOSE === '1') console.log(msg);
}

function sleep(ms) { return new Promise((resolveSleep) => setTimeout(resolveSleep, ms)); }

/**
 * Wrap a QdrantClient method so transient connection resets are retried with backoff.
 * Real errors (non-transient) and the final retry failure propagate unchanged.
 */
function wrapWithConnectionRetry(client, methodName, attempts) {
  const original = client[methodName];
  if (typeof original !== 'function') return;
  const bound = original.bind(client);
  client[methodName] = async function (...args) {
    let lastErr;
    for (let attempt = 0; attempt <= attempts; attempt++) {
      try {
        return await bound(...args);
      } catch (err) {
        if (!isTransientConnectionError(err) || attempt === attempts) throw err;
        lastErr = err;
        await sleep(RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)]);
      }
    }
    throw lastErr;
  };
}

// Methods the sync/search/MCP paths call on the client. Connection-level retries only.
const CLIENT_RETRY_METHODS = [
  'getCollection', 'createCollection', 'deleteCollection', 'createPayloadIndex',
  'upsert', 'delete', 'scroll', 'count', 'search', 'query', 'retrieve',
];

// TurboQuant compression vs F32: fp32 = 32 bits per dimension, so the ratio is
// 32/bitCount. Covers bits8 ('4x'), bits4 ('8x') and the legacy extreme bits
// still accepted by the server on existing collections (bits2 → '16x',
// bits1_5 → '~21.3x', bits1 → '32x'). Returns null for unparseable bits values
// — callers must surface that honestly (never fake a ratio).
function turboCompressionRatio(bits) {
  // 'bits1_5' is Qdrant's spelling for 1.5 bits — Number('1_5') is NaN, so the
  // underscore must become a decimal point before parsing.
  const n = Number(String(bits || '').replace(/^bits/, '').replace('_', '.'));
  if (!Number.isFinite(n) || n <= 0) return null;
  const r = 32 / n;
  return Number.isInteger(r) ? `${r}x` : `~${r.toFixed(1)}x`;
}

// Resolve project root from --project argument or fallback to cwd
function resolveProjectRoot() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--project' && i + 1 < args.length) {
      return resolve(args[i + 1]);
    }
  }
  return process.cwd();
}

const PROJECT_ROOT = resolveProjectRoot();
const STATE_FILE = join(PROJECT_ROOT, '.gsd', '.qdrant-sync-state.json');

const EXCLUDED_DIRS = new Set([
  '.git', 'node_modules', 'vendor', 'bower_components', '.next', 'dist', 'build', 'coverage', '.turbo', '.vercel', '.idea', '.vscode', '.bg-shell', '.gsd', 'gsd-qdrant-knowledge',
  // Python virtualenvs: vendored site-packages (typing_extensions, anyio, …) are third-party
  // code with no project value and otherwise drown real source in retrieval results.
  '.venv', 'venv', '.conda', 'virtualenv', '.virtualenv',
  // Tool-generated indices/ caches (no project knowledge): GitNexus index, Qdrant storage.
  '.gitnexus', '.qdrant', '.storage',
  // Build/output directories across ecosystems (never hand-written source).
  'out', 'out-tsc', '.output', '.nuxt', '.svelte-kit', '.astro', '.docusaurus', '.expo', '.vite', '.bun',
  '.cache', '.parcel-cache', '.pnpm', '.pnpm-store', '.yarn', '.yarn-cache', '.npm',
  // Test/report generators that emit huge, useless artifacts into the KB.
  'playwright-report', 'test-results', '.nyc_output', '.grunt', 'lib-cov',
  // Rust / JVM / .NET / Dart / Terraform / iOS build artifacts.
  'target', '.gradle', '.mvn', 'obj', '.dart_tool', '.terraform', 'Pods',
  // Python build/cache artifacts.
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.eggs', 'develop-eggs', 'downloads',
  'elm-stuff',
]);
// GSD-derivative directory rule: a directory whose name contains '.gsd' but is
// NOT exactly '.gsd' (e.g. '.gsd-backups', '.gsd-archives', 'foo.gsd') is a
// backup/derivative artifact with no cross-project value. The canonical '.gsd'
// is not matched here — it stays in EXCLUDED_DIRS for the generic walks and is
// indexed separately by walkGsd()'s whitelist. Pattern-based exclusion prunes
// future '.gsd-*' variants without hardcoding each one.
function isGsdVariantDir(name) { return name.includes('.gsd') && name !== '.gsd'; }
const CODE_EXTENSIONS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.rb', '.php', '.go', '.rs', '.java', '.kt', '.scala', '.cs', '.html', '.css', '.scss', '.sass', '.less', '.sql', '.sh', '.bash', '.zsh', '.ps1', '.vue', '.svelte', '.astro'
]);
const EXCLUDED_FILE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.pdf', '.zip', '.gz', '.tar', '.mp3', '.mp4', '.mov', '.woff', '.woff2', '.ttf', '.env', '.lock', '.log',
  // YAML lockfiles have no semantic value for cross-project retrieval
  '.yaml', '.yml',
  // Build artifacts / generated maps / temp + backup files
  '.map', '.tsbuildinfo', '.bak', '.tmp', '.orig', '.rej', '.swp', '.swo', '.lcov', '.pid',
]);

// Name-pattern exclusions — needed because the CODE_EXTENSIONS whitelist (.js/.css) lets
// minified bundles, source maps, and compiler-generated declaration/type files through.
// Applied in BOTH walkProjectCode and walkProjectDocs so generated noise never enters the KB.
const EXCLUDED_FILE_PATTERNS = [
  /\.min\.js$/i, /\.min\.css$/i, /\.bundle\.js$/i,                       // minified / bundled artifacts
  /\.map$/i,                                                              // source maps
  /\.d\.ts$/i,                                                            // compiler-generated declaration files
  /\.generated\./i,                                                      // *.generated.* generators
  /^npm-debug\.log/i, /^yarn-error\.log/i, /^yarn-debug\.log/i,          // package-manager debug logs
  /^\.DS_Store$/,
];
const LOCKFILE_NAMES = new Set([
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'composer.lock',
  'Gemfile.lock', 'poetry.lock', 'uv.lock', 'mix.lock', 'deno.lock', 'npm-shrinkwrap.json',
]);

function isExcludedFileName(name) {
  if (LOCKFILE_NAMES.has(name)) return true;
  return EXCLUDED_FILE_PATTERNS.some((re) => re.test(name));
}

// GSD files with genuine cross-project value — only these are indexed from .gsd/
// Everything else (task plans, summaries, slice details, overrides) is project-specific noise.
const CROSS_PROJECT_GSD_FILES = new Set([
  'ROADMAP.md',       // Architecture vision, slice dependencies, demo milestones
  'CONTEXT.md',       // Milestone brief — scope, goals, constraints from discussion
  'UAT.md',           // Verified test cases — reusable patterns and edge cases
  'ASSESSMENT.md',    // Slice UAT acceptance record (run-uat writes this suffix in current GSD)
  'RESEARCH.md',      // Research findings — library comparisons, architecture analysis
  'CONTEXT-DRAFT.md', // Draft context — incremental planning artifacts
  'CODEBASE.md',      // Codebase map — structured file index for cross-project navigation
  'VISION.md',        // Project vision, principles, what's accepted/rejected
  'CHANGELOG.md',     // Release history — version tracking, feature evolution
  'SUMMARY.md',       // What was actually built — decisions, patterns, limitations (slice+task scope)
  'ROADMAP-ASSESSMENT.md' // Milestone reassessment — why the strategy changed after a slice
]);

// Files managed by GSD locally - never indexed for Qdrant to avoid duplicate context
// (GSD itself injects them per-project). Honored by walkProjectDocs so a root-level
// copy (PROJECT.md, DECISIONS.md, STATE.md...) is not embedded; ordinary project docs
// (README.md, docs/*.md, CHANGELOG.md...) ARE indexed via walkProjectDocs.
const GSD_PROJECT_FILES = new Set([
  'STATE.md',
  'REQUIREMENTS.md',
  'DECISIONS.md',
  'KNOWLEDGE.md',
  'PROJECT.md',
  'FUTURE-REQUIREMENTS.md',
  'OVERRIDES.md'      // Override metadata — no project value for cross-project embedding
]);

/**
 * Remove HTML-comment marker blocks written by external tools (gsd-qdrant,
 * gitnexus, …) from a doc's content before it is embedded. AGENTS.md is indexed
 * like any root doc, but the tool instruction blocks it carries are generic
 * boilerplate — they must never enter the vector store / cross-project search.
 * User-authored conventions outside the markers stay embedded.
 */
function stripToolMarkerBlocks(content) {
  return content.replace(/<!-- ([a-z][a-z0-9-]*):start -->[\s\S]*?<!-- \1:end -->/g, '').trim();
}

/**
 * Universal ONNX inference thread cap — model-agnostic resource control.
 *
 * @xenova/transformers v2 hardcodes the ONNX session options, so the library
 * exposes no thread knob. But EVERY embedding session in a Node process is
 * created through onnxruntime-node's InferenceSession.create — patching that
 * static factory once per process injects intraOpNumThreads/interOpNumThreads
 * into every model the process loads (the cap follows the runtime, not the
 * model — it holds for bge-m3, any future embedding model, any batch size).
 * Idempotent, never throws: a cap that cannot be applied (missing native
 * runtime, already patched) degrades to a no-op.
 *
 * @param {number} threads intra-op threads to enforce (>= 1)
 * @param {object} [ortModule] test seam — defaults to require('onnxruntime-node')
 * @returns {boolean} true when the cap was newly applied
 */
function capOnnxThreads(threads, ortModule) {
  const n = Math.floor(Number(threads));
  if (!Number.isFinite(n) || n < 1) return false;
  let ort = ortModule;
  if (!ort) {
    try { ort = require('onnxruntime-node'); } catch (_) { return false; }
  }
  const IS = ort && ort.InferenceSession;
  if (!IS || typeof IS.create !== 'function' || IS.create.__gsdCapped === true) return false;
  const origCreate = IS.create;
  function cappedCreate(buffer, options) {
    return origCreate.call(this, buffer, Object.assign({}, options, {
      intraOpNumThreads: n,
      interOpNumThreads: 1,
    }));
  }
  cappedCreate.__gsdCapped = true;
  cappedCreate.__gsdThreads = n;
  IS.create = cappedCreate;
  return true;
}

class GSDKnowledgeSync {
  constructor(options = {}) {
    // CLI flags override process.env (which overrides defaults)
    const cfg = {
      QDRANT_URL: options.QDRANT_URL || QDRANT_URL,
      COLLECTION_NAME: options.COLLECTION_NAME || process.env.COLLECTION_NAME || 'gsd_memory',
      QDRANT_QUANTIZATION: options.QDRANT_QUANTIZATION !== undefined ? options.QDRANT_QUANTIZATION : (process.env.QDRANT_QUANTIZATION || 'turbo'),
      QDRANT_TURBO_BITS: options.QDRANT_TURBO_BITS || process.env.QDRANT_TURBO_BITS || 'bits8',
      QDRANT_CHUNK_MAX: options.QDRANT_CHUNK_MAX || process.env.QDRANT_CHUNK_MAX || '1500',
      QDRANT_CHUNK_OVERLAP: options.QDRANT_CHUNK_OVERLAP || process.env.QDRANT_CHUNK_OVERLAP || '0', // guard lines at forced edges only (R004)
    };

    this.client = new QdrantClient({ url: cfg.QDRANT_URL });
    // Harden transport: retry transient connection resets (e.g. ECONNRESET from an idle
    // keep-alive socket on Windows/WSL) so a sync never aborts on a single flaky request.
    for (const methodName of CLIENT_RETRY_METHODS) {
      wrapWithConnectionRetry(this.client, methodName, RETRY_BACKOFF_MS.length);
    }
    this.projectName = basename(PROJECT_ROOT);
    this.collectionName = cfg.COLLECTION_NAME;
    // Embedding model configuration — env-overridable, bge-m3-1024 defaults.
    // install-model.js reads EMBEDDING_MODEL too; keeping both on the same env var
    // avoids a download/use mismatch. Defaults preserve the historical behaviour;
    // a future model swap is a configuration change, not a code edit.
    this.embeddingModel = process.env.EMBEDDING_MODEL || 'Xenova/bge-m3';
    this.embeddingDimensions = parseInt(process.env.EMBEDDING_DIMENSIONS, 10) || 1024;
    this.vectorName = process.env.VECTOR_NAME || 'bge-m3-1024';

    // TurboQuant configuration (Qdrant 1.18+)
    this.quantizationEnabled = cfg.QDRANT_QUANTIZATION !== 'none';
    this.turboBits = cfg.QDRANT_TURBO_BITS;
    this.turboAlwaysRam = process.env.QDRANT_TURBO_ALWAYS_RAM !== 'false'; // default: true
    this.pipeline = null;
    // Bounded-sync mode (M005/S02, D049): OPT-IN. The files-per-sync cap and
    // deferral apply ONLY to the isolated lazy-sync child (src/gsd-qdrant-sync-child.js,
    // spawned by the MCP auto_retrieve path). The classic CLI sync (setup/sync and the
    // CLI context lazy trigger) keeps the unbounded v2.4.0 behaviour: index everything.
    this.boundedSync = options.boundedSync === true;
    // Isolated-sync delegation guard (M005/S01): true while a detached sync child
    // has been spawned but has not closed yet. Set SYNCHRONOUSLY before the spawn
    // so a burst cannot double-spawn in the window before the child writes the lock.
    this._syncDelegatePending = false;
    // Crash-recovery flag: true when the last background sync child was killed by
    // a signal (SIGKILL/OOM/etc.). While set, the background-sync cooldown must
    // NOT suppress the next trigger — respawn after a crash is recovery, not
    // busy-session spam. Reset on the next successful spawn.
    this._syncChildCrashed = false;
  }

  /**
   * Chunk markdown at true heading boundaries — THIN DELEGATE to src/chunk-splitter.js.
   * The pure module (D012: same decomposition precedent as chunk-expander.js) owns the
   * splitting decision so boundary logic is testable without this class; this shim keeps
   * the call-site signature. The third parameter is now GUARD LINES (R004: default 0)
   * applied ONLY at forced edges — not character overlap. Returned records carry
   * splitStrategy/endBoundary so the Qdrant payload can record the split decision (R006).
   * Body deliberately never touches `this` — it must work as a bare prototype call.
   */
  chunkMarkdownContent(content, maxChars = 6000, overlapChars = 0) {
    const records = splitMarkdownContent(content, { maxChars, overlapLines: overlapChars });
    return records.map((chunk) => ({
      content: chunk.content,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      fullContent: chunk.fullContent,
      splitStrategy: chunk.splitStrategy,
      endBoundary: chunk.endBoundary,
    }));
  }

  /** Build embedding text for a markdown chunk */
  buildChunkedDocText(relPath, fullContent, payload) {
    return [
      `project:${this.projectName}`,
      `path:${relPath}`,
      `title:${payload.title || 'Unknown'}`,
      `chunk:${payload.chunkIndex + 1}/${payload.totalChunks}`,
      // File-level metadata for context
      payload.section ? `section: ${payload.section}` : null,
      // The chunk content itself
      payload.content,
    ].filter(Boolean).join('\n');
  }

  /** Build payload for a markdown chunk */
  async buildChunkedDocPayload(filePath, fullContent, relPath, docIndex, chunkIdx, totalChunks, chunkData) {
    const metadata = this.extractMetadata(filePath, fullContent);
    const ids = this.extractGsdIds(relPath, fullContent);
    
    // Extract the section title from the chunk content
    const sectionMatch = chunkData.content.match(/^(#{1,6}\s+.+)$/m);
    const section = sectionMatch ? sectionMatch[1] : null;

    return {
      project_id: this.projectName,
      type: 'doc',
      source: relPath,
      _parent_file: relPath,
      
      // Chunk metadata
      parentId: this.makePointId('doc', relPath),
      chunkIndex: chunkIdx,
      totalChunks: totalChunks,
      
      // Line range within original file
      startLine: chunkData.startLine,
      endLine: chunkData.endLine,
      
      // Split decision (R006): HOW this chunk was produced and where it ends
      split_strategy: chunkData.splitStrategy,
      end_boundary: chunkData.endBoundary,
      
      // Content — only this chunk's content
      content: chunkData.content,
      
      // File-level metadata
      title: metadata.title,
      section: section,
      kindDetail: 'markdown',
      
      // GSD IDs found in this file
      gsdIds: ids,
      
      // Timestamp
      timestamp: Date.now(),
    };
  }

  async init() {
    await this.ensureCollection(this.collectionName);
    try {
      const { pipeline, env } = require('@xenova/transformers');
      // Use the same cache directory as install-model.js (postinstall) so the
      // model downloaded during npm install is reused — avoids re-downloading.
      env.cacheDir = join(process.env.HOME || process.env.USERPROFILE || '.', '.cache', 'huggingface', 'hub');
      // Universal thread cap (resource control): when GSD_QDRANT_ONNX_THREADS is
      // set (sync paths default it to 2), ONNX inference is capped for EVERY model
      // this process loads — embedding can no longer saturate all cores.
      const onnxThreads = parseInt(process.env.GSD_QDRANT_ONNX_THREADS, 10);
      if (Number.isFinite(onnxThreads) && onnxThreads >= 1) capOnnxThreads(onnxThreads);
      this.pipeline = await pipeline('feature-extraction', this.embeddingModel);
      // Prime the model: the very first forward pass on a cold Xenova/ONNX bge-m3
      // can return a zero/garbage vector, which makes the first `context` search
      // return ZERO results (below threshold) even though matches exist. A dummy
      // warmup inference here makes the first real query embed correctly.
      await this.embedText('warmup');
    } catch (err) {
      if (process.env.GSD_QDRANT_VERBOSE === '1') {
        console.warn('⚠️  Transformers not available, using placeholder embeddings');
      }
    }
  }

  async ensureCollection(collectionName) {
    const collectionConfig = this.buildCollectionConfig();

    try {
      const existing = await this.client.getCollection(collectionName);
      const vectors = existing?.config?.params?.vectors;
      const namedVector = vectors && !Array.isArray(vectors) ? vectors[this.vectorName] : null;

      // Dimension mismatch — model changed (e.g. codebert-768 → bge-m3-1024).
      if (namedVector && namedVector.size !== this.embeddingDimensions) {
        console.error(`[qdrant] Vector dimension mismatch: ${this.collectionName} has ${namedVector.size}-dim (${this.vectorName}), need ${this.embeddingDimensions}. Recreating collection...`);
        await this.client.deleteCollection(collectionName);
        await this.client.createCollection(collectionName, collectionConfig);
        console.error(`[qdrant] Collection ${collectionName} recreated with ${this.vectorName} (${this.embeddingDimensions}-dim). Full re-index required.`);
        await this.ensureFullTextIndex(collectionName);

        // Reset sync state to force full re-index
        try {
          await fs.mkdir(dirname(this._syncStatePath()), { recursive: true });
          await fs.writeFile(this._syncStatePath(), JSON.stringify({ lastSync: null, indexed: {} }, null, 2));
        } catch (_) {}
        return;
      }

      if (!namedVector) throw new Error(`Collection ${collectionName} exists without named vector ${this.vectorName}. Recreate it.`);

      // Collection exists — align quantization settings with the actual collection
      // The collection itself becomes the source of truth when it already exists
      const existingQuant = existing?.config?.quantization_config?.turbo;
      if (existingQuant) {
        this.quantizationEnabled = true;
        this.turboBits = existingQuant.bits || 'bits8';
      } else {
        this.quantizationEnabled = false;
      }

      // Idempotent: create the BM25 full-text index on 'content' ONLY if it is
      // not already present (payload_schema). Aligning quantization above never
      // changes this — the existing collection stays the source of truth for bits.
      await this.ensureFullTextIndex(collectionName, existing.payload_schema);

      return;
    } catch (err) {
      if (err.status === 404) {
        console.error(`[qdrant] Creating collection ${collectionName} with ${this.vectorName} (${this.embeddingDimensions}-dim, Cosine)`);
        if (this.quantizationEnabled) {
          const comp = turboCompressionRatio(this.turboBits);
          console.error(`[qdrant] TurboQuant enabled: ${this.turboBits} (${comp || 'compression unknown'} vs F32)`);
        }
        await this.client.createCollection(collectionName, collectionConfig);
        await this.ensureFullTextIndex(collectionName);
        return;
      }
      throw err;
    }
  }

  /**
   * Build the collection configuration object, including TurboQuant if enabled.
   * TurboQuant (Qdrant 1.18+) provides ~8x compression vs F32 with 95.6% recall (measured on 39,853 points).
   * Double the compression of scalar quantization, with faster search (smaller vectors = more CPU cache).
   * Format per: https://qdrant.tech/documentation/manage-data/quantization/
   */
  buildCollectionConfig() {
    const config = {
      vectors: { [this.vectorName]: { size: this.embeddingDimensions, distance: 'Cosine' } },
    };

    if (this.quantizationEnabled) {
      // Creation-time guard: this tool supports bits8 (default) and bits4 (opt-in)
      // only. Extreme legacy bits (< 4 bits/dim) are still accepted by the server
      // but retired here — reject loudly instead of silently creating a degraded
      // collection. Existing legacy collections are untouched (align path never
      // rebuilds config).
      if (this.turboBits !== 'bits8' && this.turboBits !== 'bits4') {
        throw new Error(
          `Unsupported TurboQuant bits value '${this.turboBits}'.\n` +
          '   Supported: bits8 (default, 4x compression), bits4 (opt-in, 8x compression).\n' +
          '   Extreme legacy values (below 4 bits) are accepted by the server but have degraded\n' +
          '   recall and are retired from this tool.'
        );
      }
      config.quantization_config = {
        turbo: {
          bits: this.turboBits,
          always_ram: this.turboAlwaysRam,
        },
      };
    }

    return config;
  }

  /**
   * Ensure a BM25 full-text index on the payload field 'content' (Qdrant 1.20+).
   * Flat createPayloadIndex form per D041: field_schema { type:'text',
   * tokenizer:'code', lowercase:true, scoring:{ type:'bm25' } }. This index is the
   * dependency S02 (server-side re-score) consumes. NEVER throws — if the server
   * predates full-text/BM25 support or the index already exists, log and continue;
   * the vector search path keeps working regardless.
   */
  async ensureFullTextIndex(collectionName, payloadSchema) {
    // Skip create+log when a BM25 text index on 'content' already exists
    // (getCollection().payload_schema.content.params). Re-aligning an existing
    // collection must not re-issue createPayloadIndex nor print noise on every
    // setup/sync/context run — the index is additive and already present.
    const existingContent = payloadSchema && payloadSchema.content;
    if (existingContent && existingContent.params && existingContent.params.type === 'text'
        && existingContent.params.scoring && existingContent.params.scoring.type === 'bm25') {
      return;
    }
    try {
      await this.client.createPayloadIndex(collectionName, {
        field_name: 'content',
        field_schema: {
          type: 'text',
          tokenizer: 'code',
          lowercase: true,
          scoring: { type: 'bm25' },
        },
        wait: true,
      });
      console.error(`[qdrant] full-text BM25 index on 'content' (tokenizer=code)`);
    } catch (err) {
      console.warn(`[qdrant] full-text BM25 index on 'content' skipped: ${err && err.message ? String(err.message) : String(err)}`);
    }
  }

  async syncAll() {
    const summary = await this.syncToGsdMemory();
    console.log(`✅ Sync complete! Total points indexed: ${summary.total}`);
    return summary;
  }

  indexedFileKey(type, relPath) {
    // Use a delimiter that cannot appear in filesystem paths (ASCII 0x01)
    // This avoids ambiguity when paths contain underscores (e.g. src/gsd_qdrant_mcp/index.js)
    return `indexed_${type}\x01${relPath}`;
  }

  async syncToGsdMemory(options = {}) {
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    console.log(`📦 Syncing to unified ${this.collectionName} collection...`);
    const gsdDir = join(PROJECT_ROOT, '.gsd');
    const hasGsdDir = existsSync(gsdDir);

    if (!hasGsdDir) {
      console.log('  ℹ️  .gsd directory not found - indexing code only');
    }

    // Check if collection exists and has points. If empty, force full re-index.
    let collectionEmpty = false;
    try {
      const countResult = await this.client.count(this.collectionName);
      const total = countResult.count ?? countResult.total ?? 0;
      if (total === 0) {
        console.log('  ℹ️  Collection is empty — starting fresh index');
        collectionEmpty = true;
      }
    } catch (_) {
      // Collection doesn't exist yet — will be created in init()
      collectionEmpty = true;
    }

    const gsdMdFiles = hasGsdDir ? await this.walkGsd(gsdDir) : [];
    // ALL project .md outside .gsd/ (recursively — docs/ and nested folders included):
    // agent-facing documentation is exactly what retrieval should enrich context with.
    const projectMdFiles = await this.walkProjectDocs(PROJECT_ROOT);
    const mdFiles = gsdMdFiles.concat(projectMdFiles);
    const codeFiles = await this.walkProjectCode(PROJECT_ROOT);
    const totalFiles = mdFiles.length + codeFiles.length;
    
    console.log(`📄 Found ${mdFiles.length} documentation files to index`);
    console.log(`💻 Found ${codeFiles.length} code files to index`);
    
    // First, build the document reference index (for finding related docs)
    const docIndex = await this.buildDocReferenceIndex(mdFiles);
    
    const seenIds = new Set();
    let updated = 0;
    let fileIndex = 0;

    // D049 bounded sync: fixed files-per-sync cap. Files that still need embedding
    // once the cap is reached are DEFERRED to the next sync (lastSync is NOT
    // advanced, orphan cleanup is skipped — see the end-of-sync block).
    const fileCap = this.getSyncFileCap();
    let embeddedFiles = 0;
    let capReached = false;
    const deferredFiles = [];
    
    // Load sync state — if collection is empty, start with a fresh state
    let syncState = collectionEmpty ? {} : await this.loadSyncState();
    
    // If collection has points but sync state is empty, start fresh.
    // This handles the case where the collection was recreated (e.g., vector dimension
    // mismatch, quantization upgrade) but the state file wasn't cleared.
    if (!collectionEmpty && Object.keys(syncState).filter(k => k.startsWith('indexed_')).length === 0) {
      console.log(`  ℹ️  Collection has points but sync state is empty — starting fresh index for project '${this.projectName}'`);
      syncState = {};
    }
    
    // Check if the sync state belongs to a different project.
    // If the state tracks files but Qdrant has no points for this project,
    // the state likely belongs to another project that was synced before.
    if (!collectionEmpty && Object.keys(syncState).filter(k => k.startsWith('indexed_')).length > 0) {
      const stateSampleCount = Object.keys(syncState).filter(k => k.startsWith('indexed_')).length;
      const projectPointCount = await this.countProjectPoints();
      
      // If state says we indexed N files but Qdrant has far fewer points for this project,
      // the state likely belongs to a different project. Start fresh.
      if (stateSampleCount > 10 && projectPointCount < Math.max(stateSampleCount * 0.1, 5)) {
        console.log(`  ℹ️  Sync state tracks ${stateSampleCount} files — starting fresh index`);
        syncState = {};
      }
    }
    
    // Index documentation files (.md) — chunked for better semantic granularity.
    // Each chunk gets its own Qdrant point with parentId linking back to the source file.
    let docFileIndex = 0;
    for (const filePath of mdFiles) {
      docFileIndex += 1;
      const rawDoc = await fs.readFile(filePath, 'utf8');
      // Exclude external-tool instruction blocks (gsd-qdrant / gitnexus markers)
      // so generic boilerplate never enters the vector store; user conventions stay.
      const content = stripToolMarkerBlocks(rawDoc);
      if (basename(filePath).toUpperCase().startsWith('LICENSE')) {
        verboseSync(`[sync] doc skip (license boilerplate): ${this.toProjectRelative(filePath)}`);
        if (onProgress) onProgress(docFileIndex + fileIndex, totalFiles);
        continue;
      }
      if (content.trim().length < 100) {
        verboseSync(`[sync] doc skip (stub <100 chars): ${this.toProjectRelative(filePath)}`);
        if (onProgress) onProgress(docFileIndex + fileIndex, totalFiles);
        continue;
      }
      const relPath = this.toProjectRelative(filePath);
      const id = this.makePointId('doc', relPath);
      const hash = this.hashContent(content);
      seenIds.add(relPath);
      
      // Check if already indexed
      if (syncState[this.indexedFileKey('doc', relPath)]?.hash === hash) {
        verboseSync(`[sync] doc skip (unchanged): ${relPath}`);
        if (onProgress) onProgress(docFileIndex + fileIndex, totalFiles);
        continue;
      }
      
      // Cap guard (D049): this file still needs embedding but the budget is spent —
      // defer it to the next sync instead of embedding.
      if (capReached) {
        deferredFiles.push(relPath);
        if (onProgress) onProgress(docFileIndex + fileIndex, totalFiles);
        continue;
      }

      verboseSync(`[sync] doc ${docFileIndex}/${mdFiles.length}: ${relPath}`);
      
      // Delete old chunks for this file before re-indexing
      await this.deleteOldChunks(id, relPath);
      
      // Chunk the file and index each chunk as a separate point
      const chunks = this.chunkMarkdownContent(content, 6000, 0);
      verboseSync(`[sync] doc chunks ${chunks.length} for ${relPath}`);
      const docForcedCuts = chunks.filter((c) => c.endBoundary === 'forced').length;
      if (docForcedCuts > 0) verboseSync(`[sync] forced-cuts ${docForcedCuts} for ${relPath}`);
      
      // Build all chunk items first (same payload + same embedding text as before),
      // then embed in fixed-size batches and upsert incrementally (D049).
      const docItems = [];
      for (let i = 0; i < chunks.length; i++) {
        const chunkPayload = await this.buildChunkedDocPayload(
          filePath, content, relPath, docFileIndex, i, chunks.length, chunks[i]
        );
        docItems.push({
          id: this.makeChunkPointId(id, i),
          text: this.buildChunkedDocText(relPath, content, chunkPayload),
          payload: chunkPayload,
        });
      }
      await this.embedUpsertInBatches(docItems, (doneChunks) => {
        verboseSync(`[sync] doc chunk ${doneChunks}/${chunks.length} indexed for ${relPath}`);
        if (onProgress) onProgress(docFileIndex + fileIndex - 1 + doneChunks / chunks.length, totalFiles);
      });
      
      syncState[this.indexedFileKey('doc', relPath)] = { path: relPath, type: 'doc', hash };
      updated += 1;
      embeddedFiles += 1;
      if (embeddedFiles >= fileCap) capReached = true;
      if (onProgress) onProgress(docFileIndex + fileIndex, totalFiles);
    }
    
    // Index code files — chunk into multiple points per file for better semantic granularity.
    // Each chunk gets its own Qdrant point with parentId linking back to the source file.
    const CHUNK_MAX_CHARS = parseInt(process.env.QDRANT_CHUNK_MAX || '1500', 10);
    const CHUNK_GUARD_LINES = parseInt(process.env.QDRANT_CHUNK_OVERLAP || '0', 10); // guard LINES, forced edges only

    for (const filePath of codeFiles) {
      fileIndex += 1;
      const fileStartedAt = Date.now();
      const content = await fs.readFile(filePath, 'utf8');
      const relPath = this.toProjectRelative(filePath);
      verboseSync(`[sync] file ${fileIndex}/${codeFiles.length}: ${relPath}`);
      const fileHash = this.hashContent(content);
      seenIds.add(relPath);
      
      // Check if already indexed — skip entire file if hash unchanged
      if (syncState[this.indexedFileKey('code', relPath)]?.hash === fileHash) {
        verboseSync(`[sync] skip unchanged: ${relPath}`);
        if (onProgress) onProgress(docFileIndex + fileIndex, totalFiles);
        continue;
      }

      // Cap guard (D049): budget spent — defer this file to the next sync.
      if (capReached) {
        deferredFiles.push(relPath);
        if (onProgress) onProgress(docFileIndex + fileIndex, totalFiles);
        continue;
      }

      // Delete old chunks for this file before re-indexing with new content
      const parentId = this.makePointId('code', relPath);
      await this.deleteOldChunks(parentId, relPath);

      // Chunk the file and index each chunk as a separate point.
      // Qdrant requires integer or UUID IDs — we derive numeric chunk IDs by hashing
      // (parentId, chunkIndex) to ensure uniqueness while keeping traceability.
      const chunks = this.chunkFileContent(content, CHUNK_MAX_CHARS, CHUNK_GUARD_LINES);
      verboseSync(`[sync] chunks ${chunks.length} for ${relPath}`);
      const forcedCuts = chunks.filter((c) => c.endBoundary === 'forced').length;
      if (forcedCuts > 0) verboseSync(`[sync] forced-cuts ${forcedCuts} for ${relPath}`);
      
      // Build all chunk items first (same payload + same embedding text as before),
      // then embed in fixed-size batches and upsert incrementally (D049).
      const codeItems = [];
      for (let i = 0; i < chunks.length; i++) {
        // Build embedding text from the chunk content + file-level metadata
        const chunkPayload = await this.buildChunkedCodePayload(
          filePath, content, relPath, docIndex, i, chunks.length, chunks[i]
        );
        codeItems.push({
          id: this.makeChunkPointId(parentId, i),
          text: this.buildChunkedCodeText(relPath, content, chunkPayload),
          payload: chunkPayload,
        });
      }
      await this.embedUpsertInBatches(codeItems, (doneChunks) => {
        verboseSync(`[sync] chunk ${doneChunks}/${chunks.length} indexed for ${relPath}`);
        if (onProgress) onProgress(docFileIndex + fileIndex - 1 + doneChunks / chunks.length, totalFiles);
      });
      
      syncState[this.indexedFileKey('code', relPath)] = { path: relPath, type: 'code', hash: fileHash };
      updated += 1; // Count as one "file" updated (even though it creates multiple points)
      embeddedFiles += 1;
      if (embeddedFiles >= fileCap) capReached = true;
      verboseSync(`[sync] file done in ${Date.now() - fileStartedAt}ms: ${relPath}`);
      if (onProgress) onProgress(docFileIndex + fileIndex, totalFiles);
    }
    
    let deleted = 0;
    if (deferredFiles.length === 0) {
      deleted = await this.deleteMissingPoints(seenIds, syncState);

      // Second pass: scan all points in the collection for this project and delete any
      // that no longer have a corresponding file on disk. This catches orphans whose
      // syncState entry was lost (corrupted state, manual file deletion, etc.).
      const staleOrphans = await this.deleteStaleProjectPoints(seenIds);
      deleted += staleOrphans;

      syncState.lastSync = new Date().toISOString();
    } else {
      // Cap hit (D049): seenIds is INCOMPLETE, so orphan cleanup would delete
      // legitimate points — skip it. NOT advancing lastSync is the correctness
      // mechanism: hasFileChangesSinceLastSync re-detects the deferred files on
      // the next sync (new via the 'New' branch, modified via mtime > old
      // lastSync). Hashes of already-processed files ARE saved, so the next
      // sync does not re-embed them.
      console.error(`[sync] file cap reached (${embeddedFiles}/${fileCap}) — deferred ${deferredFiles.length} file(s) to next sync; lastSync not advanced, orphan cleanup skipped`);
    }
    await this.saveSyncState(syncState);
    
    console.log(`  ✅ Updated ${updated}, deleted ${deleted}${deferredFiles.length > 0 ? `, deferred ${deferredFiles.length}` : ''}`);
    return { total: mdFiles.length + codeFiles.length, updated, deleted, deferred: deferredFiles.length };
  }

  // ─── Lazy delta-sync trigger (R0xx / S05) ────────────────────────────
  // Cheap staleness probe WITHOUT reading or embedding anything: stat mtime vs
  // the last sync timestamp, plus detection of files that were deleted since
  // (their indexed_* keys no longer resolve to an on-disk path). Both checks are
  // mtime/Set operations only — no hashing, no embedding — so a retrieval trigger
  // that finds nothing costs ~nothing.
  // Structural diff — mirrors what `cli sync` does: index files present locally
  // but not yet indexed, remove files indexed but no longer present, refresh
  // files touched since the last sync. This is deliberately NOT mtime-only, so
  // brand-new files are detected even when their mtime is older than lastSync
  // (Windows 1-second granularity, git checkout preserving mtime, copied files).
  //
  // The local set is reconstructed to match sync's skip rules CHEAPLY (no content
  // read, no embedding): docs skip LICENSE boilerplate by basename and near-empty
  // stubs by byte size (<100 bytes ≈ sub-100-char stub). Code files are all
  // indexable (walkProjectCode already prunes exclusions). Keeping the skipped
  // files out of the set prevents a permanent "change" that would re-sync every
  // retrieval (sync-storm).
  async hasFileChangesSinceLastSync() {
    const state = await this.loadSyncState();
    if (!state.lastSync) return true; // never synced → needs a sync
    const lastMs = Date.parse(state.lastSync);
    if (Number.isNaN(lastMs)) return true;

    const docFiles = await this.walkProjectDocs(PROJECT_ROOT);
    const codeFiles = await this.walkProjectCode(PROJECT_ROOT);

    const indexedPaths = new Set();
    for (const [key, val] of Object.entries(state)) {
      if (key.startsWith('indexed_') && val && val.path) indexedPaths.add(val.path);
    }

    // Current indexable local set (docs filtered by cheap guards).
    const localIndexable = new Set();
    for (const filePath of codeFiles) {
      localIndexable.add(this.toProjectRelative(filePath));
    }
    for (const filePath of docFiles) {
      if (basename(filePath).toUpperCase().startsWith('LICENSE')) continue;
      try {
        const st = await fs.stat(filePath);
        if (st.size < 100) continue; // near-empty stub: never indexed
      } catch (_) {
        continue; // vanished mid-scan
      }
      localIndexable.add(this.toProjectRelative(filePath));
    }

    // 1) Deleted: indexed before but no longer on disk → orphan cleanup needed.
    for (const rel of indexedPaths) {
      if (!localIndexable.has(rel)) return true;
    }
    // 2) New: present locally and indexable but not yet indexed → embed it.
    for (const rel of localIndexable) {
      if (!indexedPaths.has(rel)) return true;
    }
    // 3) Modified: content changed since last sync (mtime probe, cheap). The
    //    content-hash skip inside syncToGsdMemory still avoids needless re-embedding.
    for (const filePath of [...docFiles, ...codeFiles]) {
      try {
        const st = await fs.stat(filePath);
        if (st.mtimeMs > lastMs) return true;
      } catch (_) {
        return true; // vanished mid-scan → treat as change
      }
    }
    return false;
  }

  // Guarded lazy sync: proceeds ONLY when BOTH conditions hold —
  //   1. no sync currently in flight, AND
  //   2. there really are file changes since the last sync.
  // If either fails, it returns false and does nothing (no repeated sync storms).
  // options.silent is accepted but IGNORED (M005/S04): the in-process sync no longer
  // runs inside the MCP serving process, and serving diagnostics log to stderr only,
  // so stdout suppression is no longer needed. Kept for call-signature compatibility.
  async syncIfStale(options = {}) {
    // Guard 1: no sync in flight. Set the in-process flag synchronously BEFORE
    // any await so concurrent calls cannot both pass the probe and start two syncs
    // (single-threaded JS). The atomic cross-process acquire below is the real
    // contention gate (FALSE = a live holder exists → do NOT start a second sync).
    if (this._syncInProgress) return false;
    this._syncInProgress = true;
    const acquired = await this.acquireSyncLock();
    if (!acquired) {
      this._syncInProgress = false;
      return false;
    }
    try {
      // Guard 2: files really changed since the last sync. Both guards must hold
      // for the sync to proceed; if either fails it is a no-op.
      if (!(await this.hasFileChangesSinceLastSync())) return false;
      await this.syncToGsdMemory();
      return true;
    } finally {
      await this.releaseSyncLock();
      this._syncInProgress = false;
    }
  }

  // Isolated lazy delta-sync trigger (M005/S01, D048/MEM155). Does NOT run the sync
  // in-process: it spawns a detached child (src/gsd-qdrant-sync-child.js) that owns
  // the SAME cross-process lock, so a crash/OOM in sync can never take down the MCP
  // stdio session. Same two guards as syncIfStale/triggerLazySync: no sync in flight
  // AND real file changes. NEVER throws (M004 never-throw): every degradation —
  // spawn failure included — lands on stderr only. Skip visibility is gated behind
  // GSD_QDRANT_VERBOSE=1; failures always log.
  async triggerIsolatedSync() {
    try {
      // Guard 1a: a previous delegation is still in flight (child spawned, not yet
      // closed). Checked synchronously BEFORE any await so concurrent callers in the
      // same tick cannot both pass.
      if (this._syncDelegatePending === true) return false;
      // Guard 1b: no in-flight sync (in-process flag OR live cross-process lock).
      if (await this.isSyncInFlight()) return false;
      // Resource control: background-sync cooldown — repeated triggers from busy
      // sessions must not spawn a fresh model-load + sync child every idle window.
      // Crash-recovery exception: if the last background child was killed by a
      // signal, or died mid-flight leaving a stale lock (dead pid), the next
      // trigger MUST respawn — recovery, not busy-session spam.
      if (await this.isBackgroundSyncInCooldown()) {
        const crashRecovery = this._syncChildCrashed === true || await this.isStaleSyncLock();
        if (!crashRecovery) {
          if (process.env.GSD_QDRANT_VERBOSE === '1') {
            console.error('[qdrant] isolated sync skipped: background-sync cooldown active');
          }
          return false;
        }
        console.error('[qdrant] background-sync cooldown bypassed: last sync child crashed (respawn = recovery)');
        this._syncChildCrashed = false;
      }
      // Set the pending flag BEFORE the guard-2 awaits and the spawn: it closes the
      // window in which a burst could double-spawn before the child writes its lock.
      this._syncDelegatePending = true;
      // Guard 2: files really changed since the last sync.
      if (!(await this.hasFileChangesSinceLastSync())) {
        this._syncDelegatePending = false;
        if (process.env.GSD_QDRANT_VERBOSE === '1') {
          console.error('[qdrant] isolated sync skipped: no file changes since last sync');
        }
        return false;
      }
      // Truthful return: the spawner reports whether a child was ACTUALLY spawned
      // (it never throws — a spawn failure logs to stderr and returns false). A
      // successful spawn starts the background-sync cooldown window.
      const spawned = this._spawnSyncChildProcess();
      if (spawned) await this.markBackgroundSync();
      return spawned;
    } catch (err) {
      // Never-throw: degrade to stderr, never propagate to the retrieval caller.
      this._syncDelegatePending = false;
      console.error(`[qdrant] isolated sync skipped: ${err && err.message ? err.message : String(err)}`);
      return false;
    }
  }

  // Protected spawner seam (D048): overridable in tests to stub the child process.
  // Spawns the standalone sync child detached; forwards its stderr (the child NEVER
  // writes stdout) and unrefs so the parent never waits. Resets the in-process
  // pending flag on close/error so later triggers can delegate again.
  // Returns true when a child was actually spawned, false when the spawn itself
  // failed (async child failures still report true — they surface via 'error').
  _spawnSyncChildProcess() {
    let child;
    try {
      child = childProcess.spawn(
        process.execPath,
        [join(__dirname, 'gsd-qdrant-sync-child.js'), '--project', PROJECT_ROOT],
        { cwd: PROJECT_ROOT, detached: true, stdio: ['ignore', 'ignore', 'pipe'] },
      );
    } catch (err) {
      this._syncDelegatePending = false;
      console.error(`[qdrant] isolated sync spawn failed: ${err && err.message ? err.message : String(err)}`);
      return false;
    }
    // Forward child diagnostics (stderr only — the child's stdout is 'ignore').
    if (child.stderr && typeof child.stderr.pipe === 'function') {
      child.stderr.pipe(process.stderr);
    }
    const clearPending = (err) => {
      this._syncDelegatePending = false;
      if (err) {
        console.error(`[qdrant] isolated sync child error: ${err && err.message ? err.message : String(err)}`);
      }
    };
    child.on('error', clearPending);
    child.on('close', (_code, signal) => {
      clearPending();
      // Killed by a signal (SIGKILL/OOM-killer/etc.) = crash: exempt the next
      // trigger from the cooldown via the crash-recovery exception above.
      if (signal) this._syncChildCrashed = true;
    });
    child.unref();
    this._syncChildCrashed = false; // fresh child: previous crash state cleared
    return true;
  }

  _syncLockPath() { return join(PROJECT_ROOT, '.gsd', '.qdrant-sync.lock'); }
  _syncStatePath() { return STATE_FILE; }
  _bgSyncCooldownPath() { return join(PROJECT_ROOT, '.gsd', '.qdrant-bg-sync.json'); }

  // ─── Resource control: background-sync cooldown ────────────────────────

  /**
   * Minimum gap between BACKGROUND (lazy) syncs: GSD_QDRANT_SYNC_COOLDOWN_MS,
   * default 300000 (5 min), NaN-guarded, floor 0 (0 = disabled). Explicit CLI
   * sync/setup NEVER consult the cooldown — only automatic triggers
   * (triggerIsolatedSync / the CLI context lazy trigger) do.
   */
  getSyncCooldownMs() {
    const n = parseInt(process.env.GSD_QDRANT_SYNC_COOLDOWN_MS, 10);
    if (!Number.isFinite(n)) return 300000;
    return Math.max(0, n);
  }

  /** True when a background sync was marked within the cooldown window. Never throws. */
  async isBackgroundSyncInCooldown() {
    const cooldownMs = this.getSyncCooldownMs();
    if (cooldownMs === 0) return false;
    try {
      const raw = await fs.readFile(this._bgSyncCooldownPath(), 'utf8');
      const parsed = JSON.parse(raw);
      const at = parsed && parsed.at;
      return typeof at === 'number' && (Date.now() - at) < cooldownMs;
    } catch (_) {
      return false; // no marker / unreadable / malformed → no cooldown
    }
  }

  /** Record that a background sync was just triggered. Best-effort, never throws. */
  async markBackgroundSync() {
    try {
      await fs.mkdir(dirname(this._bgSyncCooldownPath()), { recursive: true });
      await fs.writeFile(this._bgSyncCooldownPath(), JSON.stringify({ at: Date.now() }), 'utf8');
    } catch (_) { /* best effort */ }
  }

  // Crash signature: the sync lock file EXISTS but its pid is dead — a previous
  // child died mid-flight (SIGKILL/OOM never runs the child's finally, so the
  // lock lingers). Cross-process safe: any process (MCP serving, CLI lazy
  // trigger) can detect it without in-memory state. Complements the in-process
  // _syncChildCrashed signal flag, which only the serving process can see.
  async isStaleSyncLock() {
    let raw;
    try {
      raw = await fs.readFile(this._syncLockPath(), 'utf8');
    } catch (_) {
      return false; // no lock file → no crash evidence
    }
    const pid = Number(raw.trim());
    if (!Number.isFinite(pid)) return false; // malformed lock → no crash evidence
    try {
      process.kill(pid, 0);
      return false; // pid alive → lock legitimately held, not stale
    } catch (_) {
      return true; // dead pid lingering in the lock → previous child crashed
    }
  }

  // True if a sync lock is held by a still-live process (cross-process guard).
  async isSyncLockHeld() {
    try {
      const raw = await fs.readFile(this._syncLockPath(), 'utf8');
      const pid = Number(raw.trim());
      if (!Number.isFinite(pid)) return false;
      process.kill(pid, 0); // throws if the pid is gone
      return true;
    } catch (_) {
      return false; // no lock file, unreadable, or stale pid
    }
  }

  // Combined in-flight check: in-process flag OR a live cross-process lock.
  async isSyncInFlight() {
    return this._syncInProgress === true || (await this.isSyncLockHeld());
  }

  /**
   * Atomic cross-process sync acquire (resource control). Returns TRUE when this
   * process HOLDS the lock after the call; FALSE when a LIVE holder was found and
   * the sync must NOT start. The 'wx' exclusive-create closes the old overwrite
   * window where two processes could both "hold" the lock and run concurrent
   * all-core ONNX syncs — the CPU pile-up. Stale locks (dead/garbage pid) are
   * reclaimed and the create retried once.
   */
  async acquireSyncLock() {
    await fs.mkdir(dirname(this._syncLockPath()), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await fs.writeFile(this._syncLockPath(), String(process.pid), { flag: 'wx' });
        return true;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        // Lock file exists: reclaim it ONLY when the holder is dead/garbage.
        let holderAlive = true;
        try {
          const raw = await fs.readFile(this._syncLockPath(), 'utf8');
          const pid = Number(raw.trim());
          if (!Number.isFinite(pid) || pid <= 0) {
            holderAlive = false; // garbage lock → stale
          } else {
            try { process.kill(pid, 0); } catch (_) { holderAlive = false; } // dead pid → stale
          }
        } catch (_) {
          holderAlive = false; // unreadable → stale
        }
        if (!holderAlive) {
          try { await fs.unlink(this._syncLockPath()); } catch (_) { /* raced: someone else reclaimed */ }
          continue; // retry the exclusive create once
        }
        return false; // live holder — the caller must NOT sync
      }
    }
    return false;
  }

  async releaseSyncLock() {
    try { await fs.unlink(this._syncLockPath()); } catch (_) {}
  }

  async searchWithContext(query, options = {}) {
    const limit = options.limit || 10;
    const vector = await this.embedText(query);

    // Composite score thresholds — unified with CLI and MCP
    const SCORE_THRESHOLD = options.scoreThreshold || 0.70;
    const FALLBACK_THRESHOLD = 0.48;

    // Prefetch-based search: broad candidate gathering then refine with composite score
    const t0 = Date.now();
    const prefetchLimit = Math.max(limit * 3, 20);

    let hits = [];
    try {
      const prefetchResult = await this.client.query(this.collectionName, {
        prefetch: {
          query: vector,
          using: this.vectorName,
          limit: prefetchLimit,
        },
        query: vector,
        using: this.vectorName,
        limit: Math.min(limit * 2, prefetchLimit),
        with_payload: true,
        with_vector: false,
      });
      hits = prefetchResult.points;
    } catch (prefetchErr) {
      // Fallback: plain search if prefetch fails (e.g. version incompatibility)
      if (process.env.GSD_QDRANT_VERBOSE === '1') {
        console.warn('[qdrant] prefetch not supported, falling back to search');
      }
      const fallbackResult = await this.client.query(this.collectionName, {
        query: vector,
        using: this.vectorName,
        limit: prefetchLimit,
        with_payload: true,
        with_vector: false,
      });
      hits = fallbackResult.points;
    }

    const elapsed = Date.now() - t0;
    if (process.env.GSD_QDRANT_VERBOSE === '1') {
      console.log('[qdrant] searchWithContext: %d raw results in %dms', hits.length, elapsed);
    }

    // Server-side BM25 re-score of the already-fetched candidates (S02-T2, D035).
    // Monotonic-additive: bm25 only ever adds a bounded term to the composite; the
    // composite stays the final arbiter and thresholds/budgets are unchanged. The
    // candidate ids and the raw query text are the same candidates the dense prefetch
    // already returned. Never throws: a missing full-text index or a failed text
    // query degrades to an empty map (bm25=0) and logs an observable skipped signal.
    const bm25CandidateIds = hits.map(hit => hit.id);
    let bm25Map;
    try {
      const rescore = await bm25Rescore(this.client, this.collectionName, bm25CandidateIds, query, {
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
      // Defensive belt-and-suspenders: bm25Rescore never throws, but a logger
      // callback or a client shim must not break the retrieval path. bm25=0 fallback.
      bm25Map = new Map();
      console.error(`[qdrant] bm25 re-score skipped: ${err && err.message ? err.message : 'unknown error'}`);
    }

    // ── Hybrid BM25 union (S05) ──────────────────────────────────────────────
    // Gated by morphological lexical intent (no hardcoded keywords). On identifier
    // queries the dense embedding is out-of-theme, so bring identifier-bearing chunks
    // into the pool via an autonomous BM25 query (no has_id). Added before the
    // composite/threshold so they flow through the same ranking; norm score is high for
    // the top lexical hits so they pass the primary threshold. Capped at
    // QDRANT_LEXICAL_LIMIT (default 3) to keep context lean. Never-throw degrade to 0.
    if (isLexicalIntent(query)) {
      const lexLimit = parseInt(process.env.QDRANT_LEXICAL_LIMIT || '3', 10);
      const denseIds = new Set(hits.map((h) => h.id));
      try {
        const lex = await bm25LexicalSearch(this.client, this.collectionName, query, lexLimit, {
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

    // Compute composite scores for unified ranking (same formula as CLI and MCP)
    const scoredHits = hits.map(hit => {
      const payload = hit.payload || {};
      const composite = calculateCompositeScore({
        similarity: hit.score,
        timestamp: payload.timestamp || (payload.lastModified ? payload.lastModified * 1000 : null),
        importance: payload.importance || 1,
        reusable: payload.reusable || false,
        projectId: payload.project_id,
        callerProjectId: options.projectId || this.projectName,
        bm25: bm25Map.get(hit.id) || 0,
      });
      return { ...hit, compositeScore: composite };
    });

    const abovePrimary = scoredHits.filter(h => h.compositeScore >= SCORE_THRESHOLD).length;
    if (process.env.GSD_QDRANT_VERBOSE === '1') {
      console.log('[qdrant] searchWithContext: %d above primary threshold (%.2f)', abovePrimary, SCORE_THRESHOLD);
    }

    // Filter by composite score with fallback
    let rankedHits = scoredHits.filter(hit => hit.compositeScore >= SCORE_THRESHOLD);
    if (rankedHits.length < 2 && scoredHits.length > 0) {
      if (process.env.GSD_QDRANT_VERBOSE === '1') {
        console.log(`[qdrant] searchWithContext: only ${rankedHits.length} results above ${SCORE_THRESHOLD.toFixed(2)}, falling back to ${FALLBACK_THRESHOLD.toFixed(2)}`);
      }
      rankedHits = scoredHits.filter(hit => hit.compositeScore >= FALLBACK_THRESHOLD);
    }

    // Apply type filter if specified
    if (options.type) {
      rankedHits = rankedHits.filter(h => h.payload.type === options.type);
    }

    // Sort by composite score descending
    rankedHits.sort((a, b) => b.compositeScore - a.compositeScore);

    return rankedHits.map((hit) => ({ score: hit.compositeScore, ...hit.payload }));
  }

  /**
   * Delete ALL points belonging to this project from the collection.
   * Uses server-side filter so only points with matching project_id are ever fetched.
   * Called during uninstall to clean up Qdrant before removing local artifacts.
   */
  async deleteAllProjectPoints() {
    let deleted = 0;
    const BATCH_SIZE = 100;

    let hasMore = true;
    while (hasMore) {
      const scrollResult = await this.client.scroll(this.collectionName, {
        limit: BATCH_SIZE,
        with_payload: false,
        with_vector: false,
        filter: {
          must: [
            { key: 'project_id', match: { value: this.projectName } }
          ]
        }
      });

      if (scrollResult.points.length === 0) {
        hasMore = false;
        break;
      }

      const pointIds = scrollResult.points.map(p => p.id);
      await this.client.delete(this.collectionName, { points: pointIds });
      deleted += pointIds.length;

      if (scrollResult.points.length < BATCH_SIZE) {
        hasMore = false;
      }
    }

    return deleted;
  }

  startWatcher() { console.log('👀 Watch mode not implemented yet. Run `gsd-qdrant-knowledge` or `gsd-qdrant-knowledge sync`.'); }

  /**
   * Walk .gsd/ directory and return only files with genuine cross-project value.
   * Uses a whitelist approach: only index ROADMAP, CONTEXT, UAT, ASSESSMENT, RESEARCH,
   * CONTEXT-DRAFT, CODEBASE, VISION, and CHANGELOG files.
   * Everything else (task plans, summaries, slice details, overrides) is project-specific noise.
   */
  /** Count total points in the collection for this project only */
  async countProjectPoints() {
    let count = 0;
    let offset = null;
    while (true) {
      const result = await this.client.scroll(this.collectionName, {
        limit: 100,
        offset,
        with_payload: false,
        with_vector: false,
        filter: {
          must: [
            { key: 'project_id', match: { value: this.projectName } }
          ]
        }
      });
      count += result.points.length;
      if (!result.next_page_offset) break;
      offset = result.next_page_offset;
    }
    return count;
  }
  async walkGsd(dir) {
    const files = [];
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...await this.walkGsd(fullPath));
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        // Universal GSD file detection: strip ALL leading prefixes, then check whitelist.
        // Works with any .gsd/ structure: milestones/, phases/, or flat.
        // Examples: 01-01-ASSESSMENT.md -> ASSESSMENT.md, M001-CONTEXT.md -> CONTEXT.md, CODEBASE.md -> CODEBASE.md
        const fileName = basename(entry.name, '.md').toUpperCase();
        // Strip all consecutive number-letter prefixes: 01-01-, M001-, S01-, 47-, etc.
        const baseName = fileName.replace(/^([A-Z]*\d+[-_])+/gi, '');

        // Whitelist check (with .md extension).
        // Note: GSD_PROJECT_FILES blacklist is used in walkProjectCode, not here.
        // The whitelist is sufficient — only cross-project valuable files are indexed.
        if (CROSS_PROJECT_GSD_FILES.has(baseName + '.md')) {
          files.push(fullPath);
        }
      }
    }
    return files;
  }
  // Recursively collect ALL .md files outside .gsd/ — nested folders (docs/, notes/...)
  // included. EXCLUDED_DIRS also prunes .gsd itself, so this walk never overlaps
  // walkGsd(); LICENSE boilerplate and tiny stubs are filtered at index time.
  async walkProjectDocs(dir) {
    const files = [];
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name) || isGsdVariantDir(entry.name)) continue;
        files.push(...await this.walkProjectDocs(join(dir, entry.name)));
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        if (isExcludedFileName(entry.name)) continue;
        if (GSD_PROJECT_FILES.has(entry.name)) continue;
        files.push(join(dir, entry.name));
      }
    }
    return files;
  }
  async walkProjectCode(dir) {
    const files = [];
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name) || isGsdVariantDir(entry.name)) continue;
        files.push(...await this.walkProjectCode(fullPath));
        continue;
      }
      if (!entry.isFile()) continue;
      // Generated / minified / lockfile noise (min bundles, source maps, *.d.ts, *.generated.*, lockfiles)
      if (isExcludedFileName(entry.name)) continue;
      // Include package.json for project dependency/context info
      if (entry.name === 'package.json') {
        files.push(fullPath);
        continue;
      }
      const ext = extname(entry.name).toLowerCase();
      if (EXCLUDED_FILE_EXTENSIONS.has(ext) || !CODE_EXTENSIONS.has(ext)) continue;
      // .md never reaches here: project documentation is walked separately
      // by walkProjectDocs and indexed through the doc pipeline (chunked,
      // doc-class payload), never as code payloads.
      files.push(fullPath);
    }
    return files;
  }
  async buildDocReferenceIndex(mdFiles) {
    const allDocs = [];
    for (const filePath of mdFiles) {
      const content = await fs.readFile(filePath, 'utf8');
      const relPath = this.toProjectRelative(filePath);
      const title = this.extractMetadata(filePath, content).title || basename(filePath);
      const ids = this.extractGsdIds(relPath, content);
      const keywords = this.buildKeywords(relPath, content, ids);
      allDocs.push({ path: relPath, title, ids, keywords });
    }
    return allDocs;
  }
  
  findRelatedDocsForCode(codeRelPath, codeContent, docIndex) {
    const codeIds = new Set(this.extractGsdIds(codeRelPath, codeContent));
    const lowerPath = codeRelPath.toLowerCase();
    const contentSlice = codeContent.toLowerCase().slice(0, 4000);
    const scored = [];
    for (const doc of docIndex) {
      let score = 0;
      const reasons = [];
      if (doc.ids.some((id) => codeIds.has(id))) {
        score += 6;
        reasons.push('shared-gsd-id');
      }
      for (const id of doc.ids) {
        if (lowerPath.includes(id.toLowerCase())) {
          score += 4;
          reasons.push('path-id-match');
          break;
        }
      }
      for (const keyword of doc.keywords) {
        if (keyword.length < 4) continue;
        if (lowerPath.includes(keyword) || contentSlice.includes(keyword)) {
          score += 1;
          reasons.push(`keyword:${keyword}`);
          if (score >= 10) break;
        }
      }
      if (score > 0) scored.push({ ...doc, score, reason: [...new Set(reasons)].join(',') });
    }
    scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return scored.slice(0, 5);
  }
  async upsertPoint(collection, point) { await this.client.upsert(collection, { points: [point] }); }
  async deleteMissingPoints(seenIds, syncState) {
    // Collect entries to delete — use stored path and type directly instead of
    // reverse-engineering from the key (which was ambiguous with underscore-encoded paths)
    const candidates = [];
    
    for (const [key, entry] of Object.entries(syncState)) {
      // Skip reserved keys
      if (key === 'lastSync') continue;
      if (!key.startsWith('indexed_')) continue;
      
      // Skip malformed entries (legacy format without type)
      const relPath = entry.path;
      const type = entry.type;
      if (!relPath || !type) {
        // Legacy entry — try to repair by removing it (orphaned data)
        delete syncState[key];
        continue;
      }
      
      if (!seenIds.has(relPath)) {
        candidates.push({ key, relPath, type });
      }
    }
    
    if (candidates.length === 0) return 0;
    
    // Before deleting, verify these points actually belong to this project.
    // This prevents cross-project collisions when two projects share the same
    // file path (e.g., both have src/cli.js) but different content.
    const candidateIds = new Set(candidates.map(({ relPath, type }) => 
      this.makePointId(type, relPath)
    ));
    
    // Scroll points for this project only and find which candidates actually exist
    const pointsToDelete = [];
    let offset = null;
    while (true) {
      const scrollResult = await this.client.scroll(this.collectionName, {
        limit: 200,
        offset,
        with_payload: ['project_id', 'source', 'type'],
        with_vector: false,
        filter: {
          must: [
            { key: 'project_id', match: { value: this.projectName } }
          ]
        }
      });
      
      for (const point of scrollResult.points) {
        if (!candidateIds.has(point.id)) continue;
        // Verify project_id matches as a safety net
        if (point.payload?.project_id !== this.projectName) continue;
        pointsToDelete.push(point.id);
      }

      if (!scrollResult.next_page_offset || scrollResult.points.length === 0) break;
      offset = scrollResult.next_page_offset;
    }
    
    if (pointsToDelete.length > 0) {
      await this.client.delete(this.collectionName, { points: pointsToDelete });
      console.log(`  🗑️  Deleted ${pointsToDelete.length} orphaned point(s) from project '${this.projectName}'`);
    }
    
    // Always clean up syncState for candidates we attempted to delete
    for (const { key } of candidates) delete syncState[key];
    
    return pointsToDelete.length;
  }

  /**
   * Second-pass orphan cleanup: scan points belonging to THIS project only and delete any
   * that no longer have a corresponding file on disk.
   * Filters by project_id so other projects' points are never touched.
   */
  async deleteStaleProjectPoints(seenIds) {
    let deleted = 0;
    const BATCH_SIZE = 50;
    
    // Scroll only points belonging to this project via Qdrant filter
    const allPointsToDelete = [];
    let offset = null;
    while (true) {
      const scrollResult = await this.client.scroll(this.collectionName, {
        limit: BATCH_SIZE,
        offset,
        with_payload: ['project_id', 'source', 'type'],
        with_vector: false,
        filter: {
          must: [
            {
              key: 'project_id',
              match: { value: this.projectName }
            }
          ]
        }
      });
      
      if (scrollResult.points.length === 0) {
        break;
      }
      
      for (const point of scrollResult.points) {
        // Double-check project_id as a safety net
        if (point.payload?.project_id !== this.projectName) continue;
        
        const relPath = point.payload?.source;
        const type = point.payload?.type;
        if (!relPath || !type) continue;
        
        // If the file is still on disk, skip it
        if (seenIds.has(relPath)) continue;
        
        allPointsToDelete.push(point.id);
      }

      if (!scrollResult.next_page_offset) break;
      offset = scrollResult.next_page_offset;
    }

    if (allPointsToDelete.length > 0) {
      await this.client.delete(this.collectionName, { points: allPointsToDelete });
      deleted += allPointsToDelete.length;
      console.log(`  🗑️  Deleted ${allPointsToDelete.length} stale point(s) from project '${this.projectName}'`);
    }
    
    return deleted;
  }

  inferType(filePath, content) {
    if (filePath.includes('STATE.md')) return 'state';
    if (filePath.includes('REQUIREMENTS.md')) return 'requirements';
    if (filePath.includes('DECISIONS.md')) return 'decision';
    if (filePath.includes('KNOWLEDGE.md')) return 'knowledge';
    if (content.includes('## Active Milestone') || content.includes('## Current State')) return 'activity';
    return 'context';
  }

  async buildDocPayload(filePath, content, relPath, fullContent) {
    const metadata = this.extractMetadata(filePath, content);
    return {
      project_id: this.projectName,
      type: 'doc',
      subtype: this.inferType(filePath, content),
      source: relPath,
      section: this.inferSection(content),
      content: content,
      summary: metadata.title || basename(filePath),
      title: metadata.title || basename(filePath),
      language: 'markdown',
      reusable: await this.isReusable(filePath, fullContent || content),
      tags: this.extractTags(content),
      importance: this.calculateImportance(filePath, content),
      timestamp: Date.now(),
      hash: this.hashContent(content)
    };
  }

  async buildCodePayload(filePath, content, relPath, docIndex = null) {
    const metadata = this.extractCodeMetadata(filePath, content, relPath);
    const lang = this.detectLanguage(filePath);
    
    // Extract only function/class signatures (not full body)
    const signatures = this.extractSignatures(content);
    
    // Extract comments (JSDoc, single-line, multi-line) - these act as semantic summaries
    const comments = this.extractComments(content);
    
    // Extract GSD IDs from code file (M003, S01, T02, etc.)
    const snippetIds = this.extractGsdIds(relPath, content);
    
    // Find related documentation files based on shared GSD IDs
    let relatedDocPaths = [];
    let relatedDocIds = [];
    if (docIndex && docIndex.length > 0) {
      const docMatches = this.findRelatedDocsForCode(relPath, content, docIndex);
      relatedDocPaths = docMatches.map(d => d.path);
      relatedDocIds = docMatches.flatMap(d => d.ids);
    }
    
    return {
      project_id: this.projectName,
      type: 'code',
      language: lang,
      source: relPath,
      summary: metadata.name || basename(filePath),
      kindDetail: metadata.kindDetail,
      content: content, // Keep full content for reference
      signatures: signatures, // Only signatures for embedding
      exports: metadata.exports,
      imports: metadata.imports,
      symbolNames: metadata.symbolNames,
      comments: comments, // JSDoc and comments for semantic context
      relatedDocPaths: relatedDocPaths, // Related documentation files
      relatedDocIds: relatedDocIds, // Related GSD IDs from docs
      timestamp: Date.now(),
      hash: this.hashContent(content)
    };
  }

  extractSignatures(content) {
    const signatures = [];
    
    // Function declarations: function name(params) { }
    const funcDecls = content.match(/function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)/g) || [];
    signatures.push(...funcDecls);
    
    // Class declarations: class Name { }
    const classDecls = content.match(/class\s+([A-Za-z_$][A-Za-z0-9_$]*)/g) || [];
    signatures.push(...classDecls);
    
    // Method declarations: methodName(params) { }
    const methodDecls = content.match(/[A-Za-z_$][A-Za-z0-9_$]*\s*\([^)]*\)\s*{/g) || [];
    signatures.push(...methodDecls.filter(m => !m.includes('function') && !m.includes('class')));
    
    // Arrow functions: const name = (params) =>
    const arrowFuncs = content.match(/const\s+[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*\([^)]*\)\s*=>/g) || [];
    signatures.push(...arrowFuncs);
    
    // Async functions: async function name
    const asyncFuncs = content.match(/async\s+function\s+([A-Za-z_$][A-Za-z0-9_$]*)/g) || [];
    signatures.push(...asyncFuncs);
    
    return [...new Set(signatures)].slice(0, 50); // Limit to avoid large embeddings
  }

  extractComments(content) {
    const comments = [];
    
    // JSDoc comments: /** ... */
    const jsdoc = content.match(/\/\*\*[\s\S]*?\*\/|\/\*\*[\s\S]*?\*$/g) || [];
    comments.push(...jsdoc);
    
    // Single-line comments: // ...
    const singleLine = content.match(/\/\/[^\n]{0,200}/g) || [];
    comments.push(...singleLine);
    
    // Multi-line comments: /* ... */
    const multiLine = content.match(/\/\*[\s\S]{0,500}\*\//g) || [];
    comments.push(...multiLine);
    
    return comments.slice(0, 30); // Limit to avoid large embeddings
  }

  inferSection(content) {
    if (content.includes('## Active Milestone')) return 'current_state';
    if (content.includes('## Milestone Registry')) return 'milestone_registry';
    if (content.includes('## Recent Decisions')) return 'recent_decisions';
    if (content.includes('## Blockers')) return 'blockers';
    if (content.includes('## Next Action')) return 'next_action';
    if (content.includes('## Requirements')) return 'requirements';
    if (content.includes('## Decisions')) return 'decisions';
    if (content.includes('## Knowledge')) return 'knowledge';
    return 'general';
  }

  async isReusable(filePath, content) {
    // For documentation files: DECISIONS.md and KNOWLEDGE.md are always reusable
    if (filePath.includes('DECISIONS.md') || filePath.includes('KNOWLEDGE.md')) {
      return true;
    }
    
    // For code files: consider reusable if the file exports something
    const ext = extname(filePath).toLowerCase();
    if (CODE_EXTENSIONS.has(ext)) {
      // Match: export default ComponentName, export function/class/const/var, async functions/classes
      const hasExport = /export\s+(?:default\s+[A-Za-z_$][\w$]*|(?:async\s+)?(?:function|class|const|let|var)\s+[A-Za-z_$][\w$]*)/.test(content);
      const hasModuleExports = /module\.exports\s*=/.test(content);
      const hasExports = /exports\.[A-Za-z_]/.test(content);
      
      if (hasExport || hasModuleExports || hasExports) {
        return true;
      }
    }
    
    return false;
  }

  extractTags(content) {
    const tags = [];
    if (content.includes('## Decisions')) tags.push('decision');
    if (content.includes('## Knowledge')) tags.push('knowledge');
    if (content.includes('Active Milestone')) tags.push('active');
    if (content.includes('## Requirements')) tags.push('requirements');
    return tags;
  }

  calculateImportance(filePath, content) {
    if (filePath.includes('STATE.md')) return 5;
    if (filePath.includes('REQUIREMENTS.md')) return 5;
    if (filePath.includes('DECISIONS.md')) return 4;
    if (filePath.includes('KNOWLEDGE.md')) return 3;
    return 2;
  }

  buildDocText(relPath, content, metadata) {
    // Legacy function — no longer used (chunking replaced this).
    // Kept for backward compatibility if needed elsewhere.
    return [`project:${this.projectName}`, `path:${relPath}`, metadata.title ? `title:${metadata.title}` : null, content].filter(Boolean).join('\n');
  }

  /**
   * Split file content at true declaration boundaries (brace-depth for js-like,
   * indentation for python, labels for bat) — THIN DELEGATE to src/chunk-splitter.js.
   * Same contract as the markdown delegate above: third parameter = GUARD LINES at
   * forced edges (default 0), records carry splitStrategy/endBoundary, no `this`.
   */
  chunkFileContent(content, maxChars = 1500, overlapChars = 0) {
    const records = splitCodeContent(content, { maxChars, overlapLines: overlapChars });
    return records.map((chunk) => ({
      content: chunk.content,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      fullContent: chunk.fullContent,
      splitStrategy: chunk.splitStrategy,
      endBoundary: chunk.endBoundary,
    }));
  }

  /** Generate a unique numeric Qdrant point ID for a chunk of a file */
  makeChunkPointId(parentFileId, chunkIndex) {
    // Hash (parent_file_id, chunk_index) to produce a deterministic integer ID.
    // This avoids string IDs which Qdrant v1.x rejects as invalid.
    const hash = crypto.createHash('md5').update(`${parentFileId}\x01${chunkIndex}`).digest('hex');
    return parseInt(hash.substring(0, 8), 16);
  }

  /** Delete old chunk points for a file before re-indexing */
  async deleteOldChunks(parentId, relPath) {
    // Find all existing chunks for this parent ID and delete them.
    // We scroll by project_id + source to find matching points efficiently.
    let deleted = 0;
    
    try {
      const BATCH_SIZE = 50;
      const idsToDelete = [];
      let offset = null;

      while (true) {
        const result = await this.client.scroll(this.collectionName, {
          limit: BATCH_SIZE,
          offset,
          with_payload: false,
          filter: {
            must: [
              { key: 'project_id', match: { value: this.projectName } },
              { key: '_parent_file', match: { value: relPath } }
            ]
          }
        });

        if (result.points.length === 0) break;

        idsToDelete.push(...result.points.map(p => p.id));

        if (!result.next_page_offset) break;
        offset = result.next_page_offset;
      }

      if (idsToDelete.length > 0) {
        await this.client.delete(this.collectionName, { points: idsToDelete });
        deleted += idsToDelete.length;
      }
    } catch (err) {
      // Scroll by filter should always work with modern Qdrant.
      // If it fails, log and skip cleanup — stale chunks will be caught by deleteStaleProjectPoints later.
      console.warn(`[qdrant] chunk cleanup for ${relPath}: ${err.message}`);
    }

    return deleted;
  }

  /** Build payload for a single chunked point */
  async buildChunkedCodePayload(filePath, fullContent, relPath, docIndex, chunkIdx, totalChunks, chunkData) {
    const metadata = this.extractCodeMetadata(filePath, fullContent, relPath);
    const lang = this.detectLanguage(filePath);

    // Doc<->Code correlation (R003/D005): mirror buildCodePayload's pattern so chunks
    // carry the same relatedDocPaths/relatedDocIds fields; empty arrays on no match.
    const docMatches = docIndex && docIndex.length > 0
      ? this.findRelatedDocsForCode(relPath, fullContent, docIndex)
      : [];
    const relatedDocPaths = docMatches.map(d => d.path);
    const relatedDocIds = docMatches.flatMap(d => d.ids || []);

    return {
      project_id: this.projectName,
      type: 'code',
      language: lang,
      source: relPath,           // Original file path (for grouping)
      _parent_file: relPath,     // Internal field for chunk cleanup queries
      
      // Chunk metadata — enables multi-snippet-per-file results in search
      parentId: this.makePointId('code', relPath),  // Base ID of the parent file point
      chunkIndex: chunkIdx,
      totalChunks: totalChunks,
      
      // Line range within original file
      startLine: chunkData.startLine,
      endLine: chunkData.endLine,
      
      // Split decision (R006): HOW this chunk was produced and where it ends
      split_strategy: chunkData.splitStrategy,
      end_boundary: chunkData.endBoundary,
      
      // Content — only this chunk's content (not full file)
      content: chunkData.content,
      
      // File-level metadata (shared across all chunks of the same file)
      summary: metadata.name || basename(filePath),
      kindDetail: metadata.kindDetail,
      exports: metadata.exports,
      imports: metadata.imports,
      symbolNames: metadata.symbolNames,
      
      // Comments — JSDoc and inline comments for semantic context (critical for retrieval)
      comments: this.extractComments(chunkData.content),
      
      // Reusable flag (computed from full file content)
      reusable: await this.isReusable(filePath, fullContent),
      // Related documentation (R003): same fields as buildCodePayload
      relatedDocPaths: relatedDocPaths,
      relatedDocIds: relatedDocIds,
      timestamp: Date.now(),
    };
  }

  /** Build embedding text for a single chunked point */
  buildChunkedCodeText(relPath, fullContent, payload) {
    // For chunks, embed the chunk content itself (not weighted header).
    // Include file-level context as prefix so CodeBERT knows what file this belongs to.
    const lang = payload.language || 'text';

    return [
      `project:${this.projectName}`,
      `path:${relPath}`,
      `language:${lang}`,
      `kind:${payload.kindDetail}`,
      // Symbol names — critical for matching queries that reference specific functions/classes
      payload.symbolNames?.length ? `symbols: ${payload.symbolNames.join(', ')}` : null,
      // Comments (JSDoc + inline) — provide semantic context about what the code does
      payload.comments?.length ? `comments: ${payload.comments.slice(0, 5).join(' | ')}` : null,
      // Exports/imports — expose module boundaries for semantic matching
      payload.exports?.length ? `exports: ${payload.exports.join(', ')}` : null,
      payload.imports?.length ? `imports: ${payload.imports.slice(0, 5).join(', ')}` : null,
      // Chunk position within file (helps with multi-chunk files)
      `chunk:${payload.chunkIndex + 1}/${payload.totalChunks}`,
      // The chunk content itself — this is what gets embedded for semantic search
      payload.content,
    ].filter(Boolean).join('\n');
  }
  async embedText(text) { if (this.pipeline) { const output = await this.pipeline(text, { pooling: 'mean', normalize: true }); return Array.from(output.data); } return this.generatePlaceholderEmbedding(text); }

  /** D049: embedding batch size for bounded sync (GSD_QDRANT_SYNC_BATCH_SIZE, default 8, min 1; NaN-guarded). */
  getSyncBatchSize() { const n = parseInt(process.env.GSD_QDRANT_SYNC_BATCH_SIZE, 10); return Number.isFinite(n) && n >= 1 ? n : 8; }
  /**
   * D049: files-per-sync cap. An explicit GSD_QDRANT_SYNC_FILE_CAP (min 1, NaN-guarded)
   * always wins. Otherwise the DEFAULT cap (50) applies ONLY in bounded mode (the
   * isolated lazy-sync child); the classic CLI path is unbounded (Infinity — v2.4.0
   * behaviour: a CLI sync must index every changed file in one run).
   */
  getSyncFileCap() {
    const n = parseInt(process.env.GSD_QDRANT_SYNC_FILE_CAP, 10);
    if (Number.isFinite(n) && n >= 1) return n;
    return this.boundedSync === true ? 50 : Infinity;
  }

  /**
   * D049: RSS guard budget in BYTES (GSD_QDRANT_SYNC_RSS_MAX_MB, default 2048,
   * NaN-guarded). '0' is a legal explicit budget (forces the guard to fire),
   * so the floor is 0, not 1.
   */
  getSyncRssMaxBytes() {
    const n = parseInt(process.env.GSD_QDRANT_SYNC_RSS_MAX_MB, 10);
    const mb = Number.isFinite(n) && n >= 0 ? n : 2048;
    return mb * 1024 * 1024;
  }

  /**
   * D049: true when the CURRENT process RSS is above GSD_QDRANT_SYNC_RSS_MAX_MB.
   * Testable seam — tests stub process.memoryUsage. NEVER throws: a guard that
   * cannot read memoryUsage must not block the sync (reads as false + verbose
   * note). The child entry uses this BEFORE taking the lock to skip gracefully.
   */
  isSyncRssOverBudget() {
    try {
      return process.memoryUsage().rss > this.getSyncRssMaxBytes();
    } catch (err) {
      verboseSync(`[sync] RSS guard read failed — proceeding: ${err && err.message ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * Embed a batch of texts in ONE feature-extraction call (D049 bounded sync).
   * Returns one vector per input text. Batch feature-extraction output is a
   * Tensor whose `data` is FLAT with `dims` [N, dim] — rows are sliced back out
   * so each vector is identical to what the single-text path would produce for
   * the same text (R012: vectors must not change). Without a pipeline it
   * degrades to per-text placeholder embeddings (offline/test path).
   */
  async embedBatch(texts) {
    if (!this.pipeline) {
      const vectors = [];
      for (const text of texts) vectors.push(await this.embedText(text));
      return vectors;
    }
    if (texts.length === 0) return [];
    const output = await this.pipeline(texts, { pooling: 'mean', normalize: true });
    const first = output.data && output.data[0];
    if (Array.isArray(first)) return Array.from(output.data, (row) => Array.from(row));
    // Tensor data is flat with dims [N, dim] — slice per row.
    const flat = Array.from(output.data);
    const dims = Array.isArray(output.dims) ? output.dims : null;
    const dim = dims && dims.length ? dims[dims.length - 1] : Math.floor(flat.length / texts.length);
    const rows = [];
    for (let i = 0; i < texts.length; i++) rows.push(flat.slice(i * dim, (i + 1) * dim));
    return rows;
  }

  /**
   * Upsert chunk items in fixed-size embedding batches — each upsert uses the
   * mandatory { points: [...] } operation shape (MEM012). items: [{ id, text,
   * payload }]. onBatchDone(doneChunks) fires after every upserted batch.
   */
  async embedUpsertInBatches(items, onBatchDone) {
    const batchSize = this.getSyncBatchSize();
    for (let start = 0; start < items.length; start += batchSize) {
      const slice = items.slice(start, start + batchSize);
      const vectors = await this.embedBatch(slice.map((it) => it.text));
      await this.client.upsert(this.collectionName, {
        points: slice.map((it, j) => ({ id: it.id, vector: { [this.vectorName]: vectors[j] }, payload: it.payload })),
      });
      if (onBatchDone) onBatchDone(Math.min(start + slice.length, items.length));
    }
  }
  extractMetadata(filePath, content) { const metadata = { relativePath: this.toProjectRelative(filePath) }; const titleMatch = content.match(/^#\s+(.+)$/m); if (titleMatch) metadata.title = titleMatch[1].trim(); const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---/); if (frontmatterMatch) { const dateMatch = frontmatterMatch[1].match(/date:\s+(.+)/); if (dateMatch) metadata.date = dateMatch[1].trim(); } return metadata; }
  extractGsdIds(relPath, content) { const matches = new Set(); for (const source of [relPath, content]) { const found = source.match(/\b(M\d{3}|S\d{2}|T\d{2}|R\d{3}|D\d{3})\b/g) || []; found.forEach((m) => matches.add(m)); } return [...matches]; }
  buildKeywords(relPath, content, ids) { return [...new Set([relPath, ...ids, ...((content.match(/\b[a-zA-Z][a-zA-Z0-9_-]{3,}\b/g) || []).slice(0, 80))].map((value) => value.toLowerCase()))]; }
  detectLanguage(filePath) { const ext = extname(filePath).toLowerCase(); const byExt = { '.js':'javascript','.jsx':'javascript','.mjs':'javascript','.cjs':'javascript','.ts':'typescript','.tsx':'typescript','.py':'python','.rb':'ruby','.php':'php','.go':'go','.rs':'rust','.java':'java','.kt':'kotlin','.cs':'csharp','.swift':'swift','.html':'html','.css':'css','.scss':'scss','.sql':'sql','.sh':'shell','.bash':'shell','.zsh':'shell','.ps1':'powershell','.json':'json','.yaml':'yaml','.yml':'yaml','.vue':'vue','.svelte':'svelte','.astro':'astro' }; return byExt[ext] || ext.replace('.', '') || 'text'; }
  detectScope(relPath) { const path = relPath.replace(/\\/g, '/').toLowerCase(); if (path.includes('/test') || path.includes('.test.') || path.includes('.spec.')) return 'test'; if (path.includes('/scripts/')) return 'script'; if (path.includes('/components/')) return 'component'; if (path.includes('/pages/') || path.includes('/app/')) return 'page'; if (path.includes('/api/') || path.includes('/routes/')) return 'api'; return 'code'; }
  extractCodeMetadata(filePath, content, relPath) { const baseName = basename(filePath, extname(filePath)); const exportMatches = [...content.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)?\s*([A-Za-z_][\w$]*)?/g)].map((m) => m[1]).filter(Boolean); const commonJsExports = [...content.matchAll(/module\.exports\s*=\s*([A-Za-z_][\w$]*)|exports\.([A-Za-z_][\w$]*)\s*=/g)].map((m) => m[1] || m[2]).filter(Boolean); const importMatches = [...content.matchAll(/import\s+(?:[^'"\n]+\s+from\s+)?['"]([^'"]+)['"]|require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1] || m[2]).filter(Boolean); const symbolNames = [...new Set([
    ...exportMatches,
    ...commonJsExports,
    ...[...content.matchAll(/(?:function|class|const)\s+([A-Za-z_][\w$]*)/g)].slice(0, 20).map((m) => m[1]),
  ])]; const scope = this.detectScope(relPath); const workspace = relPath.split('/')[0] || '.'; const name = symbolNames[0] || baseName; let kindDetail = scope; if (/\.(jsx|tsx)$/.test(filePath) && /<[A-Z][A-Za-z0-9]*/.test(content)) kindDetail = 'react-component'; else if (scope === 'api') kindDetail = 'api-module'; else if (scope === 'script') kindDetail = 'script'; else if (/use[A-Z]/.test(name)) kindDetail = 'hook'; return { name, symbolNames, exports: [...new Set([...exportMatches, ...commonJsExports])], imports: [...new Set(importMatches)].slice(0, 50), workspace, kindDetail }; }
  generatePlaceholderEmbedding(content) { const hash = crypto.createHash('md5').update(content).digest('hex'); const vector = new Array(this.embeddingDimensions).fill(0); for (let i = 0; i < this.embeddingDimensions; i++) { const startIdx = (i * 4) % hash.length; const hashPart = hash.substring(startIdx, startIdx + 4) || hash.substring(0, 4); vector[i] = parseInt(hashPart, 16) / 0xffff; } const norm = Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0)); if (norm > 0 && !Number.isNaN(norm)) for (let i = 0; i < this.embeddingDimensions; i++) vector[i] /= norm; return vector; }
  makePointId(kind, relPath) { return parseInt(crypto.createHash('md5').update(`${this.projectName}\x01${kind}:${relPath}`).digest('hex').substring(0, 8), 16); }
  hashContent(content) { return crypto.createHash('md5').update(content).digest('hex'); }
  toProjectRelative(filePath) { return relative(PROJECT_ROOT, filePath).replace(/\\/g, '/'); }
  async loadSyncState() {
    try {
      const content = await fs.readFile(this._syncStatePath(), 'utf8');
      return JSON.parse(content);
    } catch (_) {
      return { lastSync: null };
    }
  }
  async saveSyncState(state) {
    const dir = dirname(this._syncStatePath());
    await fs.mkdir(dir, { recursive: true });
    // Track which project last wrote this state file (shared across projects in same dir)
    state._lastProject = this.projectName;
    state._lastSyncAt = Date.now();
    await fs.writeFile(this._syncStatePath(), JSON.stringify(state, null, 2));
  }

  // Remove tool runtime artifacts on uninstall: sync-state (indexed_* ground truth)
  // and the transient sync lock. If a LIVE sync is in flight, leave files intact and
  // warn — deleting state while sync is writing could corrupt/recreate a stale state.
  async cleanupSyncRuntime() {
    const removed = [];
    if (await this.isSyncLockHeld()) {
      return { removed, warning: 'sync in flight (live lock held)' };
    }
    const statePath = this._syncStatePath();
    const lockPath = this._syncLockPath();
    if (existsSync(statePath)) {
      try {
        await fs.rm(statePath, { force: true });
        removed.push(statePath);
      } catch (_) {}
    }
    if (existsSync(lockPath)) {
      try {
        await fs.rm(lockPath, { force: true });
        removed.push(lockPath);
      } catch (_) {}
    }
    return { removed, warning: null };
  }
}

// ─── Graceful shutdown ───────────────────────────────────────────────

function setupShutdownHandler() {
  const shutdown = async () => {
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { GSDKnowledgeSync, setupShutdownHandler, isExcludedFileName, turboCompressionRatio, capOnnxThreads, isGsdVariantDir };
