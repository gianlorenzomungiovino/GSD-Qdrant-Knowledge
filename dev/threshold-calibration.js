'use strict';

/*
 * dev/threshold-calibration.js — fixture-only threshold calibration tool (M002/S01).
 *
 * Public interface (contract for downstream slices):
 *   node dev/threshold-calibration.js [--thresholds <path>] [--sensitivity]
 *
 * What this is: a self-contained dev tool that indexes a small deterministic FIXTURE
 * corpus into a disposable collection (gsd_test_calibration, deleted in `finally`),
 * runs a golden query set through a replica of the SHIPPED search pipeline
 * (src/cli.js:884-925 — queryGroups group_by 'source' / group_size / limit-scan,
 * primary-threshold filter, retry at FALLBACK when < min_passes results pass,
 * score sort, top-limit slice), and prints one CALIBRATION SCORE line plus
 * per-query diagnostics. Every numeric tunable is read ONLY from
 * dev/calibration-thresholds.json, so the user can hand-edit that file and
 * watch the score move; --sensitivity proves this internally by re-evaluating
 * the SAME held-out result lists at each sweep variant and hard-failing if
 * every variant scores identically.
 *
 * Truthful scope: fixture-only. This measures the THRESHOLD PLUMBING's sensitivity
 * on a hand-authored corpus — it is never claimed for real corpora.
 *
 * Failure mode (per M002 context — dev tool, not shipped surface): loud actionable
 * messages and nonzero exits. No silent degradation: malformed JSON, unreachable
 * server, model load failure, or identical sensitivity scores all exit nonzero.
 *
 * Zero src/ or test/ changes. Zero shipped-CLI/MCP logging touched.
 */

const fs = require('node:fs');
const { join } = require('path');

// Same require paths the test suite uses (test/*-integration.test.js style), so
// the chunking and embedding here are the SHIPPED code paths — realistic scores.
const { splitCodeContent, splitMarkdownContent } = require('../src/chunk-splitter.js');
const { QdrantClient } = require('@qdrant/js-client-rest');

// Shared deterministic fixture corpus + golden query set — one evidence base
// reused by every dev tool (the quantization benchmark in M002/S02 requires the
// same module). The data was extracted verbatim from THIS script into
// dev/fixture-corpus.js (moved, not copied). The module is pure data with no
// side effects. FIXTURE_FILES is aliased to the local name FIXTURES so every
// downstream reference in this file keeps working unchanged.
const { FIXTURE_FILES: FIXTURES, GOLDEN_QUERIES, META } = require('./fixture-corpus.js');

const VECTOR_NAME = 'bge-m3-1024';
const VECTOR_SIZE = 1024;
const EMBEDDING_MODEL = 'Xenova/bge-m3';
const CHUNK_MAX_CHARS = 1500;
const CHUNK_GUARD_LINES = 0; // dev fixture corpus: guard defaults to 0 everywhere (MEM017)

// ---------------------------------------------------------------------------
// CLI: --thresholds <path> and --sensitivity. Every numeric tunable comes
// ONLY from the JSON — this script hard-codes no thresholds.
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  let thresholdsPath = join(__dirname, 'calibration-thresholds.json');
  let sensitivity = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--thresholds') {
      if (i + 1 >= argv.length) {
        process.stdout.write('usage: node dev/threshold-calibration.js [--thresholds <path>] [--sensitivity]\n');
        process.exit(1);
      }
      thresholdsPath = argv[i + 1];
      i += 1;
    } else if (arg === '--sensitivity') {
      sensitivity = true;
    } else {
      process.stdout.write('usage: node dev/threshold-calibration.js [--thresholds <path>] [--sensitivity]\n');
      process.exit(1);
    }
  }
  return { thresholdsPath, sensitivity };
}

// ---------------------------------------------------------------------------
// Threshold config: loud actionable failure on malformed/incomplete JSON.
// ---------------------------------------------------------------------------
const REQUIRED_KEYS = ['collection', 'qdrant_url', 'primary_threshold', 'fallback_threshold', 'min_passes', 'limit', 'group_size', 'group_scan_limit', 'sensitivity_sweep'];

function loadThresholdConfig(thresholdsPath) {
  let raw;
  try {
    raw = fs.readFileSync(thresholdsPath, 'utf8');
  } catch (err) {
    process.stdout.write('CALIBRATION CONFIG ERROR: cannot read thresholds file: ' + String(thresholdsPath) + ' (' + err.code + ')\n');
    process.exit(1);
  }
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (err) {
    process.stdout.write('CALIBRATION CONFIG ERROR: malformed JSON in ' + String(thresholdsPath) + ': ' + err.message + '\n');
    process.stdout.write('  Fix the JSON and re-run — every tunable is read only from this file.\n');
    process.exit(1);
  }
  const missing = REQUIRED_KEYS.filter((k) => !(k in cfg));
  if (missing.length > 0) {
    process.stdout.write('CALIBRATION CONFIG ERROR: missing required keys: ' + missing.join(', ') + '\n');
    process.exit(1);
  }
  const numericKeys = ['primary_threshold', 'fallback_threshold', 'min_passes', 'limit', 'group_size', 'group_scan_limit'];
  for (const key of numericKeys) {
    const v = cfg[key];
    if (typeof v !== 'number' || !isFinite(v) || v < 0) {
      process.stdout.write('CALIBRATION CONFIG ERROR: key "' + key + '" must be a non-negative finite number, got ' + JSON.stringify(v) + '\n');
      process.exit(1);
    }
  }
  if (!Array.isArray(cfg.sensitivity_sweep) || cfg.sensitivity_sweep.length === 0) {
    process.stdout.write('CALIBRATION CONFIG ERROR: sensitivity_sweep must be a non-empty array\n');
    process.exit(1);
  }
  for (const variant of cfg.sensitivity_sweep) {
    const unknown = Object.keys(variant).filter((k) => k !== 'label' && !numericKeys.includes(k));
    if (unknown.length > 0) {
      process.stdout.write('CALIBRATION CONFIG ERROR: sweep variant "' + (variant.label || '(unlabeled)') + '" uses unknown keys: ' + unknown.join(', ') + '\n');
      process.exit(1);
    }
  }
  return cfg;
}

// ---------------------------------------------------------------------------
// Fixture corpus + golden query set: moved verbatim into ./fixture-corpus.js
// (required near the top of this file — see the require above), so every dev
// tool measures the SAME evidence base instead of keeping its own copy. Data is
// hand-authored and deterministic (no timestamps, no randomness); small by
// design — this is a plumbing-sensitivity harness, not a corpus benchmark.
// Do NOT re-inline copies here; edit the shared module instead, and re-run
// this script afterwards since the golden labels are coupled to the data.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Chunk the fixtures through the SHIPPED splitters (maxChars 1500, guard 0).
// ---------------------------------------------------------------------------
function buildPoints() {
  const points = [];
  let id = 0;
  for (const relPath of Object.keys(FIXTURES)) {
    const content = FIXTURES[relPath];
    let chunks;
    if (relPath.endsWith('.js')) {
      chunks = splitCodeContent(content, { maxChars: CHUNK_MAX_CHARS, overlapLines: CHUNK_GUARD_LINES, lang: 'javascript' });
    } else {
      chunks = splitMarkdownContent(content, { maxChars: CHUNK_MAX_CHARS, overlapLines: CHUNK_GUARD_LINES });
    }
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      // Mirror the shipped buildChunkedCodeText prefix shape (path + language +
      // position) so scores behave like the indexer's, not a toy embedding.
      const embedText = [
        `path:${relPath}`,
        `language:${relPath.endsWith('.js') ? 'javascript' : 'markdown'}`,
        `chunk:${i + 1}/${chunks.length}`,
        chunk.content,
      ].filter(Boolean).join('\n');
      points.push({
        id: id,
        vectorText: embedText,
        payload: {
          source: relPath, // file identity needed for golden-query scoring
          kind: relPath.endsWith('.js') ? 'code' : 'markdown',
          chunkIndex: i,
          totalChunks: chunks.length,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          split_strategy: chunk.splitStrategy,
          end_boundary: chunk.endBoundary,
          content: chunk.content,
        },
      });
      id += 1;
    }
  }
  return points;
}

// ---------------------------------------------------------------------------
// Embed via the shipped model path (install-model.js + template init):
// Xenova/bge-m3 feature-extraction, mean-pool normalize, shared HF cache dir.
// Dev-tool failure mode: loud failure, exit 1 — never placeholder embeddings.
// ---------------------------------------------------------------------------
async function loadEmbeddingPipeline() {
  let mod;
  try {
    mod = require('@xenova/transformers');
  } catch (err) {
    process.stdout.write('CALIBRATION MODEL ERROR: @xenova/transformers not loadable: ' + err.message + '\n');
    process.exit(1);
  }
  try {
    // Same cache dir as src/install-model.js so the postinstall download is reused.
    mod.env.cacheDir = join(process.env.HOME || process.env.USERPROFILE || '.', '.cache', 'huggingface', 'hub');
    const pipe = await mod.pipeline('feature-extraction', EMBEDDING_MODEL);
    return pipe;
  } catch (err) {
    // Throw (not exit) so the finally-block cleanup in main still runs — no residue.
    throw new Error('CALIBRATION MODEL ERROR: failed to load ' + EMBEDDING_MODEL + ': ' + err.message);
  }
}

async function embedText(pipe, text) {
  const output = await pipe(text, { pooling: 'mean', normalize: true });
  const vector = Array.from(output.data);
  return vector;
}

// ---------------------------------------------------------------------------
// Disposable collection lifecycle. quantization omitted = none (the shipped
// default for calibration work is non-quantized so scores are exact).
// ---------------------------------------------------------------------------
async function createCalibrationCollection(cfg) {
  const client = new QdrantClient({ url: cfg.qdrant_url });
  try {
    await client.createCollection(cfg.collection, {
      vectors: { [VECTOR_NAME]: { size: VECTOR_SIZE, distance: 'Cosine' } },
      // quantization deliberately absent → none (exact scores for calibration)
    });
  } catch (err) {
    process.stdout.write('CALIBRATION SERVER ERROR: Qdrant at ' + cfg.qdrant_url + ' unreachable or createCollection failed: ' + err.message + '\n');
    process.stdout.write('  Start the server (e.g. Qdrant on localhost:6333) or set qdrant_url in the thresholds JSON.\n');
    process.exit(1);
  }
  return client;
}

async function indexPoints(client, cfg, points, pipe) {
  for (const point of points) {
    const vector = await embedText(pipe, point.vectorText);
    if (vector.length !== VECTOR_SIZE) {
      // Throw (not exit) so the finally-block cleanup in main still runs — no residue.
      throw new Error('CALIBRATION MODEL ERROR: embedding dim ' + vector.length + ' != ' + VECTOR_SIZE + ' — model mismatch, fix before scoring.');
    }
    await client.upsert(cfg.collection, {
      points: [{ id: point.id, vector: { [VECTOR_NAME]: vector }, payload: point.payload }],
    });
  }
}

// ---------------------------------------------------------------------------
// Pipeline replica of src/cli.js:884-925 ordering:
//   queryGroups(group_by 'source', group_size, limit=scan budget) → flatten
//   → primary-threshold filter → retry at fallback when < min_passes pass
//   → score sort → top-limit slice → group by file (group_size cap).
// The raw flattened hits (held-out result lists) are returned separately so
// --sensitivity can re-evaluate every sweep variant WITHOUT re-embedding.
// ---------------------------------------------------------------------------
async function gatherRawHits(client, cfg, pipe, query) {
  const vector = await embedText(pipe, query.query);
  const groupConfig = {
    vector: { name: VECTOR_NAME, vector },
    group_by: 'source',
    group_size: cfg.group_size,
    limit: cfg.group_scan_limit,
    with_payload: true,
    with_vector: false,
  };
  const grouped = await client.queryGroups(cfg.collection, groupConfig);
  let hits = [];
  for (const group of grouped.groups) {
    hits = hits.concat(group.hits);
  }
  // Deterministic tie-break so the score is stable for fixed inputs.
  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const src = String(a.payload.source).localeCompare(String(b.payload.source));
    if (src !== 0) return src;
    return Number(a.payload.chunkIndex) - Number(b.payload.chunkIndex);
  });
  return hits;
}

function applyThresholdPipeline(rawHits, cfg) {
  const totalResults = rawHits.length;
  let passed = rawHits.filter((h) => h.score >= cfg.primary_threshold);
  const primaryCount = passed.length;
  let usedFallback = false;
  if (passed.length < cfg.min_passes && totalResults > 0) {
    passed = rawHits.filter((h) => h.score >= cfg.fallback_threshold);
    usedFallback = true;
  }
  const top = passed.slice(0, cfg.limit);
  // Group by file with group_size (defensive re-cap; grouping already ran
  // server-side) — the returned top-k sources are what golden scoring checks.
  const perFile = {};
  const finalList = [];
  for (const hit of top) {
    const src = String(hit.payload.source);
    perFile[src] = (perFile[src] || 0) + 1;
    if (perFile[src] <= cfg.group_size) finalList.push(hit);
  }
  return { primaryCount, usedFallback, finalList };
}

// ---------------------------------------------------------------------------
// Main flow. Cleanup (delete collection) lives in `finally` even when an
// assertion above throws — mirroring the R009 discipline the shipped test
// suite uses (test/chunk-adjacency-integration.test.js finally-block cleanup,
// then a no-gsd_test_* residue assertion).
// ---------------------------------------------------------------------------
(async () => {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadThresholdConfig(args.thresholdsPath);
  const client = await createCalibrationCollection(cfg);

  try {
    const points = buildPoints();
    const pipe = await loadEmbeddingPipeline();
    await indexPoints(client, cfg, points, pipe);

    process.stdout.write('CALIBRATION SCOPE: fixture-only calibration against ' + points.length + ' fixture chunks / ' + GOLDEN_QUERIES.length + ' golden queries — never claimed for real corpora.\n');

    const heldOut = [];
    let foundCount = 0;
    for (const golden of GOLDEN_QUERIES) {
      const rawHits = await gatherRawHits(client, cfg, pipe, golden);
      const result = applyThresholdPipeline(rawHits, cfg);
      const sources = result.finalList.map((h) => String(h.payload.source));
      const found = sources.includes(golden.labeledFile);
      if (found) foundCount += 1;
      heldOut.push({ golden, rawHits });
      const topScore = rawHits.length > 0 ? rawHits[0].score : 0;
      process.stdout.write(
        'QUERY ' + GOLDEN_QUERIES.indexOf(golden) + ' | expected ' + golden.labeledFile +
        ' | raw ' + rawHits.length + ' | primary-pass ' + result.primaryCount +
        ' | fallback-retry ' + (result.usedFallback ? 'yes' : 'no') +
        ' | returned ' + sources.join(',') +
        ' | top-score ' + topScore.toFixed(4) +
        ' | hit ' + (found ? 'YES' : 'NO') + '\n'
      );
    }

    const score = foundCount / GOLDEN_QUERIES.length;
    process.stdout.write('CALIBRATION SCORE: ' + score.toFixed(2) + '\n');

    if (args.sensitivity) {
      // Re-evaluate the SAME held-out raw lists at each sweep variant — no
      // re-embedding, no re-indexing. Proof: if the JSON drove nothing, all
      // scores would be identical and we hard-fail below.
      const scoreLines = [];
      for (const variant of cfg.sensitivity_sweep) {
        // Merge the variant's overrides over the shipped-default config.
        const merged = Object.assign({}, cfg);
        for (const k of Object.keys(variant)) if (k !== 'label') merged[k] = variant[k];
        let variantFound = 0;
        for (const entry of heldOut) {
          const r = applyThresholdPipeline(entry.rawHits, merged);
          const sources = r.finalList.map((h) => String(h.payload.source));
          if (sources.includes(entry.golden.labeledFile)) variantFound += 1;
        }
        const variantScore = variantFound / heldOut.length;
        scoreLines.push({ label: variant.label || '(unlabeled)', value: variantScore });
        process.stdout.write('SENSITIVITY ' + (variant.label || '(unlabeled)') + ' | score ' + variantScore.toFixed(2) + '\n');
      }
      const values = scoreLines.map((s) => s.value);
      const allSame = values.every((v) => v === values[0]);
      if (allSame) {
        // Throw (not exit) so the finally-block cleanup still runs, then the outer
        // handler makes the failure loud and nonzero — the internal proof.
        throw new Error('SENSITIVITY PROOF FAILED: every sweep variant scored identically — the thresholds JSON does not move this score. Refusing to claim calibration sensitivity.');
      }
      process.stdout.write('SENSITIVITY PROOF: ' + scoreLines.length + ' variants, ' + new Set(values).size + ' distinct score values — editing the JSON moves the score.\n');
    }
  } finally {
    // Disposable collection is always deleted, even on a mid-run failure.
    try {
      await client.deleteCollection(cfg.collection);
      process.stdout.write('CLEANUP: deleted calibration collection ' + cfg.collection + '\n');
    } catch (err) {
      process.stdout.write('CLEANUP WARNING: could not delete ' + cfg.collection + ': ' + err.message + ' — residue check below will catch leftovers.\n');
    }
  }

  // Zero-residue self-check (mirrors the shipped cleanup test discipline):
  // after the lifecycle NO gsd_test_* collection may remain.
  const collections = await client.getCollections();
  const names = (collections.collections || []).map((c) => c.name || c.collection);
  const leftover = names.filter((n) => typeof n === 'string' && n.startsWith('gsd_test_'));
  if (leftover.length > 0) {
    process.stdout.write('CLEANUP CHECK FAILED: gsd_test_* collections remain: ' + leftover.join(', ') + '\n');
    process.exit(1);
  }
  process.stdout.write('CLEANUP CHECK: no gsd_test_* collection residue remains.\n');
})().catch((err) => {
  // Loud actionable failure, nonzero exit — the dev-tool failure mode (no silent
  // degradation). Cleanup already ran in `finally` before this handler.
  process.stdout.write('CALIBRATION ERROR (fatal): ' + String(err && err.message || err) + '\n');
  process.exit(1);
});
