'use strict';

/*
 * dev/quantization-benchmark.js — fixture-only quantization benchmark (M002/S02, S02-T2).
 *
 * Public interface (contract for downstream slices):
 *   node dev/quantization-benchmark.js
 *
 * What this is: a self-contained dev tool that indexes the SHARED deterministic
 * fixture corpus (dev/fixture-corpus.js — the exact same evidence base the
 * threshold-calibration tool proved in M001/S01) once per quantization setting
 * into disposable collections (gsd_test_bench_<setting>, deleted in `finally`),
 * and prints one structured report row per setting:
 *   (a) ANN recall vs an in-script exact kNN brute-force baseline over the same
 *       stored fixture vectors — Qdrant's "Measuring ANN Recall" method: ground
 *       truth is collection-independent (computed over the in-memory fp matrix),
 *       so one baseline serves every quantization setting.
 *   (b) golden-set Recall@k and Precision@k vs each golden query's labeledFile,
 *       plus deltas vs the unquantized ('none') row. Deltas may truthfully be
 *       0.00 on a small fixture corpus — reported, never asserted non-zero.
 *   (c) vector storage size — read from the server via GET collection info
 *       (printed verbatim when present), falling back to theoretical bytes =
 *       points x dims x bits/8 labeled 'theoretical'.
 *
 * Five settings: none (quantization omitted — exact scores, the reference row),
 * bits4, bits2, bits1_5, bits1 — the TurboQuantBitSize enum values of the
 * installed client schema. The accepted PLACEMENT of quantization in the
 * createCollection body is validated empirically at runtime (first the named
 * vector config, then the top-level sibling; the schema-spelled
 * 'quantization_config' aliases are tried last only if neither 'quantization'
 * spelling is accepted) and the accepted placement is printed in the report.
 * If no placement is accepted the run hard-fails with an actionable message.
 *
 * Truthful scope: fixture-only. This measures the QUANTIZATION PLUMBING's quality
 * effect on a hand-authored corpus — it is never claimed for real corpora.
 *
 * Failure mode (per M002 context — dev tool, not shipped surface): loud actionable
 * messages and nonzero exits. No silent degradation: unreachable server, model
 * load failure, embedding dim mismatch, rejected quantization placement, a missing
 * report row, or gsd_test_* residue all exit nonzero.
 *
 * Zero src/ or test/ changes. Zero shipped-CLI/MCP logging touched. dev/
 * threshold-calibration.js untouched — it only shares the corpus module.
 */

const { join } = require('path');
const { splitCodeContent, splitMarkdownContent } = require('../src/chunk-splitter.js');
const { QdrantClient } = require('@qdrant/js-client-rest');

// Same require paths the test suite uses (test/*-integration.test.js style), so
// the chunking and embedding here are the SHIPPED code paths — realistic scores.

const VECTOR_NAME = 'bge-m3-1024';
const VECTOR_SIZE = 1024;
const EMBEDDING_MODEL = 'Xenova/bge-m3';
const CHUNK_MAX_CHARS = 1500;
const CHUNK_GUARD_LINES = 0; // dev fixture corpus: guard defaults to 0 everywhere (MEM017)

const QDRANT_URL = 'http://localhost:6333'; // per plan: fixed local dev server
const TOP_K = 5;
const COLLECTION_PREFIX = 'gsd_test_bench_';
const SETTINGS = ['none', 'bits4', 'bits2', 'bits1_5', 'bits1'];
const BITS_PER_ELEMENT = { none: 32, bits4: 4, bits2: 2, bits1_5: 1.5, bits1: 1 };

// ---------------------------------------------------------------------------
// Shared deterministic fixture corpus + golden query set — one evidence base
// reused by every dev tool (moved out of dev/threshold-calibration.js in S02-T1;
// required here unmodified). Pure data, no side effects.
// ---------------------------------------------------------------------------
const { FIXTURE_FILES, GOLDEN_QUERIES, META } = require('./fixture-corpus.js');

// ---------------------------------------------------------------------------
// Chunk the fixtures through the SHIPPED splitters (maxChars 1500, guard 0).
// Identical to dev/threshold-calibration.js so the corpus and point payloads
// (file identity for golden scoring) are the same evidence base.
// ---------------------------------------------------------------------------
function buildPoints() {
  const points = [];
  let id = 0;
  for (const relPath of Object.keys(FIXTURE_FILES)) {
    const content = FIXTURE_FILES[relPath];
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
// Dev-tool failure mode: loud failure, nonzero exit — never placeholder vectors.
// The full fp matrix stays in memory as the EXACT-kNN ground truth (Qdrant's
// "Measuring ANN Recall" method: one collection-independent baseline).
// ---------------------------------------------------------------------------
async function loadEmbeddingPipeline() {
  let mod;
  try {
    mod = require('@xenova/transformers');
  } catch (err) {
    process.stdout.write('BENCHMARK MODEL ERROR: @xenova/transformers not loadable: ' + err.message + '\n');
    process.exit(1);
  }
  try {
    // Same cache dir as src/install-model.js so the postinstall download is reused.
    mod.env.cacheDir = join(process.env.HOME || process.env.USERPROFILE || '.', '.cache', 'huggingface', 'hub');
    const pipe = await mod.pipeline('feature-extraction', EMBEDDING_MODEL);
    return pipe;
  } catch (err) {
    // Throw (not exit) so the finally-block cleanup in main still runs — no residue.
    throw new Error('BENCHMARK MODEL ERROR: failed to load ' + EMBEDDING_MODEL + ': ' + err.message);
  }
}

async function embedText(pipe, text) {
  const output = await pipe(text, { pooling: 'mean', normalize: true });
  const vector = Array.from(output.data);
  if (vector.length !== VECTOR_SIZE) {
    throw new Error('BENCHMARK MODEL ERROR: embedding dim ' + vector.length + ' != ' + VECTOR_SIZE + ' — model mismatch, fix before measuring.');
  }
  return vector;
}

// ---------------------------------------------------------------------------
// Exact kNN baseline over the in-memory fp matrix (probes = all stored fixture
// vectors). Vectors are normalized, so cosine = dot product. Deterministic
// tie-break (score desc, id asc) so the ground truth is stable.
// ---------------------------------------------------------------------------
function exactTopK(matrix, k) {
  const baseline = [];
  for (let probe = 0; probe < matrix.length; probe += 1) {
    const scored = [];
    for (let j = 0; j < matrix.length; j += 1) {
      let dot = 0;
      const other = matrix[j];
      const vp = matrix[probe];
      for (let d = 0; d < VECTOR_SIZE; d += 1) dot += vp[d] * other[d];
      scored.push({ id: j, score: dot });
    }
    scored.sort((a, b) => a.score !== b.score ? b.score - a.score : a.id - b.id);
    baseline.push(scored.slice(0, k));
  }
  return baseline;
}

// ---------------------------------------------------------------------------
// Disposable collection lifecycle. The quantization placement is validated
// empirically (the plan's contract): 'quantization' inside the named vector
// config first, then 'quantization' as a top-level createCollection sibling;
// if neither spelling is accepted, the schema-spelled 'quantization_config'
// aliases (verified this session in the installed generated_schema.d.ts) are
// tried before hard-failing. The accepted placement is printed, never guessed.
// ---------------------------------------------------------------------------
async function createBenchCollection(client, name, setting) {
  const plainVectors = () => ({ [VECTOR_NAME]: { size: VECTOR_SIZE, distance: 'Cosine' } });
  if (setting === 'none') {
    await client.createCollection(name, { vectors: plainVectors() }); // quantization deliberately absent → exact reference row
    return 'none (quantization omitted)';
  }
  const turbo = { turbo: { bits: setting } }; // TurboQuantBitSize enum value (plan: setting name IS the enum value)
  const attempts = [
    { label: 'vectors["' + VECTOR_NAME + '"].quantization', build: () => ({ vectors: { [VECTOR_NAME]: { size: VECTOR_SIZE, distance: 'Cosine', quantization: turbo } } }) },
    { label: 'createCollection.quantization (top-level sibling)', build: () => ({ vectors: plainVectors(), quantization: turbo }) },
    { label: 'vectors["' + VECTOR_NAME + '"].quantization_config', build: () => ({ vectors: { [VECTOR_NAME]: { size: VECTOR_SIZE, distance: 'Cosine', quantization_config: turbo } } }) },
    { label: 'createCollection.quantization_config (top-level sibling)', build: () => ({ vectors: plainVectors(), quantization_config: turbo }) },
  ];
  const failures = [];
  for (const attempt of attempts) {
    try {
      await client.createCollection(name, attempt.build());
      return attempt.label;
    } catch (err) {
      const msg = String(err && err.message || err);
      // Connection failure is a dead server, not a placement issue — no point retrying.
      if (/ECONNREFUSED|fetch failed|connection|network|timed out/i.test(msg)) {
        throw new Error('BENCHMARK SERVER ERROR: Qdrant at ' + QDRANT_URL + ' unreachable while creating ' + name + ': ' + msg + ' — start the server (e.g. on localhost:6333) and re-run.');
      }
      failures.push(attempt.label + ': ' + msg);
    }
  }
  throw new Error('BENCHMARK QUANTIZATION ERROR: server rejected every quantization placement for turbo bits=' + setting +
    ' (' + failures.join(' || ') + ') — the installed client/server pair does not accept this enum in any tried position; re-check dist/types/openapi/generated_schema.d.ts before claiming a result.');
}

// ---------------------------------------------------------------------------
// Shared search primitive. Empirically (verified against the installed @qdrant/
// js-client-rest v1.19 + Qdrant 1.19.2 in this session) client.query() resolves
// to a SearchRequest envelope { points: [...], ... }, NOT a bare array — iterate
// the unwrapped points array, with defensive handling of a future bare-array
// shape. A non-array, non-envelope result is a hard error, not a silent empty.
// ---------------------------------------------------------------------------
async function queryPoints(client, collection, vec, k) {
  const res = await client.query(collection, {
    vector: { name: VECTOR_NAME, vector: vec },
    limit: k,
    with_payload: true,
    with_vector: false,
  });
  if (Array.isArray(res)) return res; // defensive: future bare-array shape
  if (res && Array.isArray(res.points)) return res.points;
  if (res && res.result && Array.isArray(res.result.points)) return res.result.points;
  throw new Error('BENCHMARK SERVER ERROR: client.query returned an unexpected, non-enumerable shape for ' + collection + ' — re-check the installed client SearchRequest return contract before measuring.');
}

// ---------------------------------------------------------------------------
// Golden-set scoring for one collection: top-K search per golden query, count
// hits whose payload.source is the labeledFile. Precision@k = relevant-in-top-k
// / k; Recall@k = relevant-in-top-k / total corpus points for that file.
// Averages over the golden set are returned; deltas vs the none row are computed
// by the caller and may truthfully be 0.00 (reported, never asserted).
// ---------------------------------------------------------------------------
async function goldenScores(client, collection, goldVecs, points) {
  const relevantTotalByFile = {};
  for (const p of points) relevantTotalByFile[p.payload.source] = (relevantTotalByFile[p.payload.source] || 0) + 1;
  let recallSum = 0;
  let precisionSum = 0;
  for (let g = 0; g < GOLDEN_QUERIES.length; g += 1) {
    const golden = GOLDEN_QUERIES[g];
    const hits = await queryPoints(client, collection, goldVecs[g], TOP_K);
    let rel = 0;
    for (const hit of hits) {
      if (String(hit.payload.source) === golden.labeledFile) rel += 1;
    }
    precisionSum += rel / TOP_K;
    recallSum += relevantTotalByFile[golden.labeledFile] > 0 ? rel / relevantTotalByFile[golden.labeledFile] : 0;
  }
  return {
    recall: recallSum / GOLDEN_QUERIES.length,
    precision: precisionSum / GOLDEN_QUERIES.length,
  };
}

// ---------------------------------------------------------------------------
// ANN-vs-exact recall for one collection: probes = all stored fixture vectors,
// ANN top-k via client.query, recall = mean |intersection| / k.
// ---------------------------------------------------------------------------
async function annRecall(client, collection, matrix, baseline) {
  let hits = 0;
  for (let probe = 0; probe < matrix.length; probe += 1) {
    const ann = await queryPoints(client, collection, matrix[probe], TOP_K);
    const truth = new Set(baseline[probe].map((s) => s.id));
    for (const h of ann) if (truth.has(h.id)) hits += 1;
  }
  return hits / (matrix.length * TOP_K);
}

// ---------------------------------------------------------------------------
// Vector storage size: GET collection info; print server-provided byte fields
// verbatim when present, else theoretical bytes = points x dims x bits/8 labeled
// 'theoretical'.
// ---------------------------------------------------------------------------
async function storageEvidence(client, collection, points, setting) {
  let info = null;
  try {
    const res = await client.getCollection(collection);
    info = res && res.result ? res.result : res;
  } catch (err) {
    // Absence of collection info is not fatal here — the theoretical fallback
    // below is labeled 'theoretical', and the config echo still documents intent.
    void err;
  }
  if (info && info.sizes) {
    return 'server ' + JSON.stringify(info.sizes);
  }
  const bytes = (points.length * VECTOR_SIZE * BITS_PER_ELEMENT[setting]) / 8;
  return 'theoretical ' + bytes + ' bytes (points x ' + VECTOR_SIZE + ' dims x ' + BITS_PER_ELEMENT[setting] + ' bits/8)';
}

// ---------------------------------------------------------------------------
// Main flow. Cleanup (delete every created collection) lives in `finally` even
// when an assertion above throws — mirroring the R009 discipline the shipped
// test suite uses, then a no-gsd_test_* residue self-check.
// ---------------------------------------------------------------------------
(async () => {
  const client = new QdrantClient({ url: QDRANT_URL });
  const created = [];
  let baseline = null;
  let matrix = null;
  let goldVecs = null;
  let points = null;

  try {
    try {
      await client.getCollections(); // cheap liveness probe before any indexing work
    } catch (err) {
      throw new Error('BENCHMARK SERVER ERROR: Qdrant at ' + QDRANT_URL + ' unreachable: ' + String(err && err.message || err) + ' — start the server (e.g. on localhost:6333) and re-run.');
    }

    points = buildPoints();
    const pipe = await loadEmbeddingPipeline();
    matrix = [];
    for (const p of points) matrix.push(await embedText(pipe, p.vectorText));
    goldVecs = [];
    for (const golden of GOLDEN_QUERIES) goldVecs.push(await embedText(pipe, golden.query));

    // One exact-kNN ground truth over the fp matrix — shared by all settings.
    baseline = exactTopK(matrix, TOP_K);

    process.stdout.write(
      'BENCHMARK SCOPE: fixture-only quantization benchmark on ' + points.length + ' fixture chunks / ' + META.corpusFileCount + ' files (' + VECTOR_SIZE + '-dim fp vectors held in memory as exact-kNN ground truth) / ' + GOLDEN_QUERIES.length + ' golden queries, k=' + TOP_K + ', settings ' + SETTINGS.join(',') + ' — never claimed for real corpora.\n'
    );

    let placementNote = null;
    let noneRecall = null;
    let nonePrecision = null;
    const reported = [];

    for (const setting of SETTINGS) {
      const collection = COLLECTION_PREFIX + setting;
      created.push(collection);
      const placement = await createBenchCollection(client, collection, setting);
      if (setting !== 'none' && placementNote === null) placementNote = placement;

      // Upsert identical points/vectors into each collection — one batched call
      // per collection (10x-load protection: request count stays at 1 per
      // collection instead of one per point).
      await client.upsert(collection, {
        points: points.map((p) => ({ id: p.id, vector: { [VECTOR_NAME]: matrix[p.id] }, payload: p.payload })),
      });

      const recall = await annRecall(client, collection, matrix, baseline);
      const golden = await goldenScores(client, collection, goldVecs, points);
      if (setting === 'none') {
        noneRecall = golden.recall;
        nonePrecision = golden.precision;
      }
      const storage = await storageEvidence(client, collection, points, setting);

      process.stdout.write(
        'BENCH ' + setting +
        ' | recall-ann-vs-exact ' + recall.toFixed(4) +
        ' | golden-recall@' + TOP_K + ' ' + golden.recall.toFixed(4) +
        ' | golden-prec@' + TOP_K + ' ' + golden.precision.toFixed(4) +
        ' | delta-recall-vs-none ' + (golden.recall - noneRecall).toFixed(2) +
        ' | delta-prec-vs-none ' + (golden.precision - nonePrecision).toFixed(2) +
        ' | storage ' + storage +
        ' | points ' + points.length + '\n'
      );
      reported.push(setting);
    }

    process.stdout.write('BENCHMARK QUANTIZATION PLACEMENT: accepted at ' + placementNote + ' (validated at runtime; printed, never assumed)\n');

    // Missing report line for any setting is a failure mode, not a partial success.
    const missing = SETTINGS.filter((s) => reported.indexOf(s) === -1);
    if (missing.length > 0) {
      throw new Error('BENCHMARK REPORT ERROR: missing report rows for settings: ' + missing.join(', '));
    }
  } finally {
    // Disposable collections are always deleted, even on a mid-run failure.
    for (const name of created) {
      try {
        await client.deleteCollection(name);
      } catch (err) {
        process.stdout.write('CLEANUP WARNING: could not delete ' + name + ': ' + String(err && err.message || err) + ' — residue check below will catch leftovers.\n');
      }
    }
    if (created.length > 0) {
      process.stdout.write('CLEANUP: deleted ' + created.length + ' benchmark collections ' + created.join(', ') + '\n');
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
  // degradation). Cleanup already ran in `finally` before this handler. The
  // compact stack excerpt localizes which call failed (fetch/undici errors give
  // only "fetch failed" as message — the frames are the actionable part).
  const detail = String(err && err.message || err);
  // Undici's generic "fetch failed" TypeError carries the real network error
  // (ECONNREFUSED, timeout, socket hangup) in err.cause — surface it.
  const cause = err && err.cause ? ' | cause: ' + String((err.cause && err.cause.message) || err.cause) : '';
  process.stdout.write('BENCHMARK ERROR (fatal): ' + detail + cause + '\n');
  if (err && err.stack) {
    const frames = String(err.stack).split('\n').filter((l) => l.includes(' at ')).slice(0, 5);
    if (frames.length > 0) process.stdout.write(frames.join('\n') + '\n');
  }
  process.exit(1);
});
