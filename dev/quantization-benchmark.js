'use strict';

/*
 * dev/quantization-benchmark.js — quantization benchmark v2 on the snapshot base
 * (M003/S03, S03-T1; the D032 v2 contract).
 *
 * Public interface (stable import contract — S03-T2's live demo and the CLI main
 * compose EXACTLY these functions; no demo duplicates the measurement logic):
 *   runBenchmarkSettings(client, snapshotPoints, baseVectorsConfig, opts) -> async rows[]
 *   buildMergedVectorsConfig(baseVectorsConfig, setting)                 -> pure merged config
 *   probeAcceptedPlacement(client, name, baseVectorsConfig, setting)     -> async accepted label
 *   selectProbeIds(ids, maxProbes)                                      -> pure canonical id list
 *   exactTopK(vectorsById, probeIds, k)                                 -> pure ground truth rows
 *   annRecallFromRows(annRows, baselineRows, k)                         -> pure recall
 *   formatBenchRow(rowSpec)                                             -> pure 'BENCH ...' line
 *   assertRowsCoverSettings(rows, settings)                             -> pure completeness guard
 *   assertNoTestResidue(collections)                                    -> pure residue guard
 *
 * Zero-argument CLI (D029 — no flags; tuning ONLY via QDRANT_BENCH_MAX_PROBES /
 * QDRANT_MIN_POINTS read at the CLI boundary, never inside a pure core):
 *   node dev/quantization-benchmark.js
 *   Resolves the collection ONLY through the S01 resolver (./.mcp.json at cwd),
 *   captures it through the S02 snapshot engine, and prints in this order:
 *     [snapshot] collection= / [snapshot] points= / [snapshot] fingerprint /
 *     [benchmark] declared=<...> actual=<...> placement=<...> (declared-vs-actual from
 *     live server truth plus the empirically accepted create-collection placement) /
 *     the guardrail decision / then one BENCH row per quantization setting (above-min
 *     only).
 *   Exit codes stay the health/guardrail/error channel (MEM072's discipline):
 *     0 = measured | 2 = guardrail refusal claiming NO quality (no collections created)
 *     | 1 = actionable error. Distinct codes so a branch never mistakes a connection
 *     failure for "collection too small".
 *
 * What v2 is (D032; D027 retired v1's fixture-only evidence base): measurement runs
 * on REAL stored vectors — the snapshot's OWN vectors are the probes, and the ground
 * truth is a brute-force exact top-k in memory over the captured float vectors
 * (cosine = dot on normalized vectors, tie-break score desc then id asc). There is
 * no model load, no re-embedding, and no hand-authored corpus anywhere in this file:
 * the v1 model/embedding pipeline, corpus require, golden query set, and golden-recall/
 * precision row fields are DELETED outright. The report's only quality signal is
 * ANN-vs-exact recall — deltas vs the unquantized reference row are REPORTED, never
 * asserted non-zero (they may truthfully be 0.00 on small data). The recall tables
 * published by Qdrant for bits8/bits4 are the EXTERNAL baseline cited for the quality
 * claim (bits8 recall is close to float16; bits4 is opt-in), while the ANN-vs-exact
 * delta itself stays measured INTERNALLY against the brute-force baseline (unchanged).
 *
 * Configs are never hardcoded: each disposable copy (gsd_test_bench_<setting>, batch
 * size <= 64 with the {points:[...]} envelope per MEM012, deleted in a finally that
 * runs even if an assertion above threw, then the gsd_test_* residue self-check)
 * mirrors the LIVE collection's own vector config with turbo merged into its named
 * vector. The accepted PLACEMENT of quantization is discovered empirically and
 * printed, never assumed: named-vector 'quantization' first, top-level sibling
 * 'quantization' second, the schema-spelled 'quantization_config' aliases last; for
 * the 'none' setting the body WITHOUT quantization is the only attempt.
 *
 * Failure modes (loud, never silent — nonzero exit, no partial report):
 *   - .mcp.json absent/invalid    -> the resolver's own actionable Error ("missing required keys: ..."), exit 1
 *   - dead server / ECONNREFUSED  -> "BENCHMARK SERVER ERROR: ... | cause: ...", exit 1 (placement retries stop)
 *   - collection absent           -> probeActualQuantization / captureCollection's "does not exist" / "no usable CollectionInfo", exit 1
 *   - snapshot != declared        -> captureCollection's completeness guard, exit 1
 *   - CollectionInfo without params.vectors -> "BENCHMARK CONFIG ERROR", exit 1
 *   - every quantization placement rejected -> "BENCHMARK QUANTIZATION ERROR" naming all attempts, exit 1
 *   - any requested setting missing a row -> "BENCHMARK REPORT ERROR" (assertRowsCoverSettings), exit 1
 *   - gsd_test_* residue after cleanup    -> "CLEANUP CHECK FAILED", exit 1 (assertNoTestResidue)
 *   - non-numeric point id        -> BigInt(id)'s TypeError surfaced verbatim (ids here are numeric uints)
 *   - malformed ANN result shape -> "BENCHMARK SERVER ERROR" naming the unexpected shape, exit 1
 *
 * This is a dev-only module. Zero src/ or test/ changes; no shipped-surface logging touched.
 */

// S01 source of truth (resolveProjectConfig / probeActualQuantization / formatQuantState) — imported unmodified.
const { resolveProjectConfig, probeActualQuantization, formatQuantState } = require('./mcp-config-resolver.js');
// S02 snapshot engine (capture/fingerprint/guardrail/format) — imported unmodified.
const { captureCollection, computeFingerprint, evaluateGuardrail, formatFingerprintLine } = require('./snapshot-capture.js');

const { QdrantClient } = require('@qdrant/js-client-rest');

const TOP_K = 5;
const COLLECTION_PREFIX = 'gsd_test_bench_'; // every disposable copy (three settings + the placement probe) shares this prefix
const PROBE_COLLECTION = COLLECTION_PREFIX + 'probe'; // the no-loop placement probe (above-min path only)
const SETTINGS = ['none', 'bits8', 'bits4']; // bits8 = default (turbo8), bits4 = opt-in — Qdrant 1.20 supported enum values
const BITS_PER_ELEMENT = { none: 32, bits8: 8, bits4: 4 };
const BENCH_MAX_PROBES = 50; // probe cap — bounds the request count at 3 x 50 queries regardless of collection size
const COPY_BATCH_SIZE = 64; // <= the documented upsert batch ceiling; request count scales with batches, not points
const DEFAULT_MIN_POINTS = 2000; // guardrail default; the QDRANT_MIN_POINTS override is read ONLY at the CLI boundary

// ---------------------------------------------------------------------------
// Canonical numeric point id — BigInt form so a number and its string form hash
// identically (same convention as S02's fingerprint core; non-numeric ids make
// BigInt() throw and the TypeError surfaces verbatim, as documented above).
// ---------------------------------------------------------------------------
function canonicalizePointId(rawId) {
  if (typeof rawId === 'string' && /^[0-9]+$/.test(rawId)) return rawId;
  const asBigInt = BigInt(rawId);
  if (asBigInt < 0) throw new Error(`canonicalizePointId: negative id ${asBigInt} — Qdrant numeric ids are unsigned uint64`);
  return asBigInt.toString();
}

// ---------------------------------------------------------------------------
// Probe selection: deterministic, type- and form-insensitive (numeric sort over
// BigInt-canonical ids), de-duplicated, capped at maxProbes regardless of N.
// Returns canonical id STRINGS — the ids stay stable across runs and clients.
// ---------------------------------------------------------------------------
function selectProbeIds(ids, maxProbes = BENCH_MAX_PROBES) {
  const cap = Number(maxProbes);
  if (!Number.isInteger(cap) || cap < 1) {
    throw new Error(`selectProbeIds: maxProbes must be a positive integer (got ${maxProbes})`);
  }
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('selectProbeIds: ids required (non-empty array of numeric point ids)');
  }
  const seen = new Set();
  const unique = [];
  for (const rawId of ids) {
    const canonical = canonicalizePointId(rawId);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      unique.push(canonical);
    }
  }
  unique.sort((a, b) => {
    const ba = BigInt(a), bb = BigInt(b);
    if (ba < bb) return -1;
    if (ba > bb) return 1;
    return 0;
  });
  return unique.slice(0, cap);
}

// ---------------------------------------------------------------------------
// Exact-kNN ground truth (pure): cosine = dot over normalized vectors — norms are
// computed per call so unnormalized stored vectors (synthetic tests) still rank
// by true cosine. Tie-break is score desc then id asc (BigInt compare), so the
// baseline is fully deterministic. Returns one row-array per probeId, ALIGNED to
// the probeIds argument order.
// ---------------------------------------------------------------------------
function exactTopK(vectorsById, probeIds, k) {
  if (!Number.isInteger(k) || k < 1) throw new Error(`exactTopK: k must be a positive integer (got ${k})`);
  if (!Array.isArray(probeIds) || probeIds.length === 0) throw new Error('exactTopK: probeIds required (non-empty array)');
  if (!vectorsById) throw new Error('exactTopK: vectorsById required (map of canonical id -> float vector)');

  const entries = []; // [canonicalId, vector] — fixed iteration order; ranking is order-independent anyway
  for (const key of Object.keys(vectorsById)) entries.push([canonicalizePointId(key), vectorsById[key]]);

  const baselineRows = [];
  for (const probeIdRaw of probeIds) {
    const probeId = canonicalizePointId(probeIdRaw);
    let probeVec = null;
    for (const [id, vec] of entries) if (id === probeId) probeVec = vec;
    if (!probeVec) throw new Error(`exactTopK: no stored vector for probe id '${probeId}' — snapshot and probe set disagree`);
    if (!Array.isArray(probeVec) || probeVec.length === 0) throw new Error(`exactTopK: probe '${probeId}' has no usable vector array`);

    const scored = [];
    for (const [id, vec] of entries) {
      if (!Array.isArray(vec)) throw new Error(`exactTopK: id '${id}' has no usable vector array — malformed snapshot vector`);
      if (vec.length !== probeVec.length) {
        throw new Error(`exactTopK: dimension mismatch — probe '${probeId}' has ${probeVec.length} dims, id '${id}' has ${vec.length}`);
      }
      let dot = 0, nA = 0, nB = 0;
      for (let d = 0; d < probeVec.length; d += 1) {
        dot += probeVec[d] * vec[d];
        nA += probeVec[d] * probeVec[d];
        nB += vec[d] * vec[d];
      }
      const score = nA > 0 && nB > 0 ? dot / Math.sqrt(nA * nB) : 0;
      scored.push({ id: id, score: score });
    }
    scored.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score; // score desc...
      const ba = BigInt(a.id), bb = BigInt(b.id);
      return ba < bb ? -1 : ba > bb ? 1 : 0; // ...then id asc (numeric, not lexicographic)
    });
    baselineRows.push(scored.slice(0, k));
  }
  return baselineRows;
}

// ---------------------------------------------------------------------------
// ANN-vs-exact recall (pure): recall = mean over probes of |intersection| / k.
// Row ids are canonicalized before comparison, so a number- and a string-form
// server id both match the baseline.
// ---------------------------------------------------------------------------
function annRecallFromRows(annRows, baselineRows, k) {
  if (!Number.isInteger(k) || k < 1) throw new Error(`annRecallFromRows: k must be a positive integer (got ${k})`);
  if (!Array.isArray(annRows) || !Array.isArray(baselineRows)) {
    throw new Error('annRecallFromRows: annRows and baselineRows must both be arrays');
  }
  if (annRows.length !== baselineRows.length || annRows.length === 0) {
    throw new Error(`annRecallFromRows: probe count mismatch (ann ${annRows.length}, baseline ${baselineRows.length}, must be equal and non-zero)`);
  }
  let hits = 0;
  for (let i = 0; i < annRows.length; i += 1) {
    if (!Array.isArray(annRows[i]) || !Array.isArray(baselineRows[i])) {
      throw new Error(`annRecallFromRows: probe ${i} rows are not arrays`);
    }
    const truth = new Set(baselineRows[i].map((row) => canonicalizePointId(row.id)));
    let counted = 0;
    for (const hit of annRows[i]) {
      if (counted >= k) break; // an over-emitted ANN row cannot inflate recall past 1.0
      if (truth.has(canonicalizePointId(hit.id))) counted += 1;
    }
    hits += counted;
  }
  return hits / (annRows.length * k);
}

// ---------------------------------------------------------------------------
// Merge turbo into the LIVE collection's own named-vector config (pure): every
// named vector's config is deep-copied verbatim (size/distance preserved — no
// hardcoded dimension or vector-name literal), any quantization the base already
// carries is STRIPPED first (the live gsd_memory collection reports a quantized
// config; the copies must declare THEIR OWN setting, not inherit), then turbo is
// merged INSIDE the named vector — matching the empirically-first placement.
// 'none' strips and adds nothing (the exact reference row).
// ---------------------------------------------------------------------------
function buildMergedVectorsConfig(baseVectorsConfig, setting) {
  if (SETTINGS.indexOf(setting) === -1) {
    throw new Error(`buildMergedVectorsConfig: unknown setting '${setting}' (expected one of ${SETTINGS.join(', ')})`);
  }
  if (!baseVectorsConfig || typeof baseVectorsConfig !== 'object') {
    throw new Error('buildMergedVectorsConfig: baseVectorsConfig required (mirror the live info.config.params.vectors)');
  }
  const merged = {};
  for (const name of Object.keys(baseVectorsConfig)) {
    const base = baseVectorsConfig[name];
    if (!base || typeof base !== 'object') {
      throw new Error(`buildMergedVectorsConfig: named vector '${name}' has no usable config object`);
    }
    const copy = JSON.parse(JSON.stringify(base)); // deep copy of plain server data
    delete copy.quantization;
    delete copy.quantization_config;
    if (Object.keys(copy).length === 0) {
      throw new Error(`buildMergedVectorsConfig: named vector '${name}' config is empty after stripping quantization — cannot mirror size/distance`);
    }
    if (setting !== 'none') copy.quantization = { turbo: { bits: setting } };
    merged[name] = copy;
  }
  if (Object.keys(merged).length === 0) {
    throw new Error('buildMergedVectorsConfig: baseVectorsConfig has no named vectors — nothing to merge into');
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Empirical placement discovery for ONE settings variant (async, creates and
// returns only the accepted label; the CALLER owns any created collection's
// deletion). Attempt order is fixed and recorded: named-vector 'quantization'
// first, top-level sibling 'quantization' second, the schema-spelled
// 'quantization_config' aliases last; 'none' gets exactly one attempt (the body
// WITHOUT quantization) and a rejection throws. A connection failure aborts
// immediately — a dead server is not a placement problem.
// ---------------------------------------------------------------------------
async function probeAcceptedPlacement(client, name, baseVectorsConfig, setting) {
  const vectors = buildMergedVectorsConfig(baseVectorsConfig, setting);
  const firstVectorName = Object.keys(vectors)[0];
  if (setting === 'none') {
    try {
      await client.createCollection(name, { vectors: vectors });
      return 'none (quantization omitted)';
    } catch (err) {
      const msg = String(err && err.message || String(err));
      if (/ECONNREFUSED|fetch failed|connection|network|timed out/i.test(msg)) {
        throw new Error(`BENCHMARK SERVER ERROR: Qdrant unreachable while probing 'none' on '${name}': ${msg} — start the server (e.g. on localhost:6333) and re-run.`);
      }
      throw new Error(`BENCHMARK QUANTIZATION ERROR: the unquantized create body was rejected for '${name}' (${msg}) — the reference row cannot be established.`);
    }
  }
  const turbo = { turbo: { bits: setting } };
  const attempts = [
    { label: `vectors["${firstVectorName}"].quantization`, body: { vectors: JSON.parse(JSON.stringify(vectors)) } },
    { label: 'createCollection.quantization (top-level sibling)', body: { vectors: buildMergedVectorsConfig(baseVectorsConfig, 'none'), quantization: turbo } },
    { label: `vectors["${firstVectorName}"].quantization_config`, body: (() => {
        const v = JSON.parse(JSON.stringify(vectors));
        v[firstVectorName].quantization_config = turbo;
        delete v[firstVectorName].quantization;
        return { vectors: v };
      })() },
    { label: 'createCollection.quantization_config (top-level sibling)', body: { vectors: buildMergedVectorsConfig(baseVectorsConfig, 'none'), quantization_config: turbo } },
  ];
  const failures = [];
  for (const attempt of attempts) {
    try {
      await client.createCollection(name, attempt.body);
      return attempt.label;
    } catch (err) {
      const msg = String(err && err.message || String(err));
      if (/ECONNREFUSED|fetch failed|connection|network|timed out/i.test(msg)) {
        throw new Error(`BENCHMARK SERVER ERROR: Qdrant unreachable while creating '${name}': ${msg} — start the server (e.g. on localhost:6333) and re-run.`);
      }
      failures.push(`${attempt.label}: ${msg}`);
    }
  }
  throw new Error(`BENCHMARK QUANTIZATION ERROR: server rejected every quantization placement for turbo bits=${setting} (${failures.join(' || ')}) — the installed client/server pair does not accept this enum in any tried position; re-check dist/types/openapi/generated_schema.d.ts before claiming a result.`);
}

// ---------------------------------------------------------------------------
// Storage evidence for one copy: server-provided byte fields verbatim when the
// CollectionInfo carries them, else theoretical bytes computed from the LIVE
// config's own size field (never a hardcoded dimension), labelled 'theoretical'.
// Absent info is not fatal — the theoretical fallback is explicitly labelled.
// ---------------------------------------------------------------------------
async function storageEvidence(client, collectionName, pointsCount, setting, vectorSize) {
  let info = null;
  try {
    const res = await client.getCollection(collectionName);
    info = res && res.result ? res.result : res;
  } catch (err) {
    void err; // the labelled fallback below is the honest report in this case
  }
  if (info && info.sizes) {
    return 'server ' + JSON.stringify(info.sizes);
  }
  const size = Number(vectorSize);
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(`storageEvidence: invalid vector size from live config (got ${vectorSize}) — cannot compute theoretical bytes`);
  }
  const bytes = (pointsCount * size * BITS_PER_ELEMENT[setting]) / 8;
  return `theoretical ${bytes} bytes (${pointsCount} points x ${size} dims x ${BITS_PER_ELEMENT[setting]} bits/8)`;
}

// ---------------------------------------------------------------------------
// Shared search primitive (MEM012-adjacent client contract): client.query resolves
// to a SearchRequest envelope, NOT a bare array — unwrap defensively and hard-fail
// on an unexpected shape rather than reporting a silent empty.
// ---------------------------------------------------------------------------
async function queryPoints(client, collection, vectorName, vec, k) {
  const res = await client.query(collection, {
    vector: { name: vectorName, vector: vec },
    limit: k,
    with_payload: false,
    with_vector: false,
  });
  if (Array.isArray(res)) return res; // defensive: future bare-array shape
  if (res && Array.isArray(res.points)) return res.points;
  if (res && res.result && Array.isArray(res.result.points)) return res.result.points;
  throw new Error(`BENCHMARK SERVER ERROR: client.query returned an unexpected, non-enumerable shape for '${collection}' — re-check the installed client SearchRequest return contract before measuring.`);
}

// ---------------------------------------------------------------------------
// One measured row for one setting (async): create copy (placement discovered,
// never assumed) -> batched verbatim copy (the {points:[...]} envelope per
// MEM012, batches <= 64) -> ANN query per probe -> exact-vs-ANN recall ->
// storage evidence. Cleanup of the created copy is the CALLER's finally (runBenchmarkSettings
// deletes every copy even if an assertion inside the try above threw).
// ---------------------------------------------------------------------------
async function measureSetting(client, setting, snapshotPoints, baseVectorsConfig, probeIds, vectorsById, baselineRows, opts) {
  const k = opts.k;
  const collectionName = opts.collectionPrefix + setting;
  const created = []; // names actually created, for the caller's finally cleanup
  try {
    const acceptedLabel = await probeAcceptedPlacement(client, collectionName, baseVectorsConfig, setting);
    created.push(collectionName); // created BEFORE any assertion can throw — the finally must still delete it

    // Verbatim copy of the snapshot points — ids, payloads and NAMED-VECTOR objects
    // as captured; no re-embedding, no reshaping. Batched upserts with the {points:[...]} envelope.
    for (let i = 0; i < snapshotPoints.length; i += COPY_BATCH_SIZE) {
      const batch = snapshotPoints.slice(i, i + COPY_BATCH_SIZE).map((p) => ({ id: p.id, payload: p.payload, vector: p.vector }));
      await client.upsert(collectionName, { points: batch });
    }

    const vectorName = Object.keys(buildMergedVectorsConfig(baseVectorsConfig, 'none'))[0];
    const annRows = [];
    for (const probeId of probeIds) annRows.push(await queryPoints(client, collectionName, vectorName, vectorsById[probeId], k));
    const recall = annRecallFromRows(annRows, baselineRows, k);

    const vectorSize = buildMergedVectorsConfig(baseVectorsConfig, 'none')[vectorName].size;
    const storage = await storageEvidence(client, collectionName, snapshotPoints.length, setting, vectorSize);

    return {
      setting: setting,
      collection: collectionName,
      acceptedPlacement: acceptedLabel,
      recall: recall,
      storage: storage,
      pointsCount: snapshotPoints.length,
      probes: probeIds.length,
      created: created,
    };
  } finally {
    // Cleanup runs even when a probe query or recall computation threw above —
    // a disposable copy never leaks on a failed measurement.
    for (const name of created) {
      try {
        await client.deleteCollection(name);
      } catch (err) {
        // Loud residue warning; the final assertNoTestResidue self-check is the hard gate.
        process.stdout.write(`CLEANUP WARNING: could not delete ${name}: ${String(err && err.message || String(err))} — residue check will catch leftovers.\n`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// The three-setting loop (async): select probes from the snapshot ids, build the
// in-memory float vectors once (shared by every setting — Qdrant's "Measuring
// ANN recall" method: ground truth is collection-independent), then measure each
// setting and compute deltas vs the 'none' reference row. Deletes every copy in
// a finally that runs even if an assertion inside the try above threw, then
// asserts row completeness (a missing row is a failure, not a partial report).
// Returns the row objects — formatting stays with formatBenchRow (the CLI and
// the demo print them; neither re-implements measurement).
// opts: { settings?, k?, maxProbes?, collectionPrefix?, vectorsById?, minPoints? }
// ---------------------------------------------------------------------------
async function runBenchmarkSettings(client, snapshotPoints, baseVectorsConfig, opts = {}) {
  const settings = Array.isArray(opts.settings) ? opts.settings.slice() : SETTINGS.slice();
  if (settings.length === 0) throw new Error('runBenchmarkSettings: settings must be a non-empty list');
  const k = Number.isInteger(opts.k) ? opts.k : TOP_K;
  const maxProbes = Number.isInteger(opts.maxProbes) ? opts.maxProbes : BENCH_MAX_PROBES;
  const prefix = typeof opts.collectionPrefix === 'string' ? opts.collectionPrefix : COLLECTION_PREFIX;
  if (!Array.isArray(snapshotPoints) || snapshotPoints.length === 0) {
    throw new Error('runBenchmarkSettings: snapshotPoints required (non-empty array of captured points)');
  }

  // Probe ids: deterministic numeric-canonical selection, capped regardless of N.
  const probeIds = selectProbeIds(snapshotPoints.map((p) => p.id), maxProbes);

  // In-memory float vectors from the captured NAMED-VECTOR objects — the single
  // source of truth for both the exact baseline and the ANN probe queries.
  const vectorsById = opts.vectorsById || extractNamedVectors(snapshotPoints, baseVectorsConfig);

  // Qdrant's "Measuring ANN recall" method: ground truth is collection-INDEPENDENT,
  // so the exact baseline is computed ONCE over the captured float vectors and shared
  // by every setting (3x work saved at 10x load; the ranking never depends on a copy).
  const baselineRows = exactTopK(vectorsById, probeIds, k);

  const rows = [];
  for (const setting of settings) {
    // measureSetting owns each copy's finally-delete, so a mid-loop throw still
    // leaves the failed copy deleted before the error bubbles to the CLI boundary.
    const row = await measureSetting(client, setting, snapshotPoints, baseVectorsConfig, probeIds, vectorsById, baselineRows, { k, collectionPrefix: prefix });
    rows.push(row);
  }

  // Deltas vs the reference row — REPORTED only, never asserted non-zero.
  const reference = rows.filter((r) => r.setting === 'none');
  const baseRecall = reference.length > 0 ? reference[0].recall : null;
  for (const row of rows) {
    row.deltaRecall = row.setting === 'none' ? 0 : (baseRecall === null ? null : row.recall - baseRecall);
  }
  // A missing report row for any setting is a failure mode, not a partial success.
  assertRowsCoverSettings(rows, settings);
  return rows;
}

// Extract each point's vector under its named-vector key into a plain float array
// keyed by canonical id (pure): snapshot vectors are {"<name>":[...]} objects —
// unwrap the single named entry, preserving the stored floats verbatim.
function extractNamedVectors(snapshotPoints, baseVectorsConfig) {
  if (!baseVectorsConfig) throw new Error('extractNamedVectors: baseVectorsConfig required to resolve the named-vector key');
  const names = Object.keys(baseVectorsConfig);
  if (names.length !== 1) {
    throw new Error(`extractNamedVectors: expected EXACTLY one named vector (got ${names.length ? JSON.stringify(names) : 'none'}) — the benchmark measures a single named vector space`);
  }
  const name = names[0];
  const out = {};
  for (const p of snapshotPoints) {
    const id = canonicalizePointId(p.id);
    let vec = p.vector;
    if (vec && typeof vec === 'object' && !Array.isArray(vec)) {
      const vkeys = Object.keys(vec);
      if (vkeys.length !== 1 || vkeys[0] !== name) {
        throw new Error(`extractNamedVectors: point '${id}' carries an unexpected named-vector set (${JSON.stringify(vkeys)}) for expected '${name}'`);
      }
      vec = vec[vkeys[0]];
    }
    if (!Array.isArray(vec)) throw new Error(`extractNamedVectors: point '${id}' has no float vector under '${name}'`);
    out[id] = Array.from(vec); // verbatim floats
  }
  return out;
}

// ---------------------------------------------------------------------------
// Completeness guard: every requested setting must have a row.
// ---------------------------------------------------------------------------
function assertRowsCoverSettings(rows, settings = SETTINGS) {
  if (!Array.isArray(rows)) throw new Error('assertRowsCoverSettings: rows must be an array');
  const present = new Set(rows.map((r) => r && r.setting));
  const missing = settings.filter((s) => !present.has(s));
  if (missing.length > 0) {
    throw new Error('BENCHMARK REPORT ERROR: missing report rows for settings: ' + missing.join(', '));
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Row formatter (pure): the exact v2 row shape — no golden/model fields exist in
// it, and deltas print with an explicit sign. Refuses incomplete row specs.
// ---------------------------------------------------------------------------
function fmtSigned(value) {
  const v = Number(value);
  return (v >= 0 ? '+' : '') + v.toFixed(2); // "-0.00" prints as "-0.00" only for true negatives
}
function formatBenchRow(rowSpec) {
  if (!rowSpec || typeof rowSpec !== 'object') {
    throw new Error('formatBenchRow: rowSpec required (object with setting/recall/deltaRecall/storage/pointsCount/probes)');
  }
  const requiredNumbers = { recall: rowSpec.recall, delta: rowSpec.deltaRecall, points: rowSpec.pointsCount, probes: rowSpec.probes };
  for (const key of Object.keys(requiredNumbers)) {
    if (!Number.isFinite(Number(requiredNumbers[key]))) {
      throw new Error(`formatBenchRow: row for setting '${rowSpec.setting}' is missing required numeric field '${key}'`);
    }
  }
  if (!rowSpec.setting || !rowSpec.storage) {
    throw new Error(`formatBenchRow: row for setting '${rowSpec.setting}' is missing required field 'storage' (server bytes or theoretical bytes labelled 'theoretical')`);
  }
  return `BENCH ${rowSpec.setting} | recall-ann-vs-exact ${Number(rowSpec.recall).toFixed(4)}` +
    ` | delta-recall-vs-none ${fmtSigned(rowSpec.deltaRecall)}` +
    ` | storage ${rowSpec.storage}` +
    ` | points ${rowSpec.pointsCount}` +
    ` | probes ${rowSpec.probes}`;
}

// ---------------------------------------------------------------------------
// Zero-residue self-check (pure — mirrors the shipped cleanup-test discipline):
// after the lifecycle NO gsd_test_* collection may remain. Accepts the client's
// getCollections() result ({ collections: [...] } or a bare array) and returns
// the offending names so the caller can report them; throws nothing (the CALLER
// decides the exit code) — but an empty array is the only passable result.
// ---------------------------------------------------------------------------
function assertNoTestResidue(collections, prefix = 'gsd_test_') {
  let names;
  if (Array.isArray(collections)) names = collections.map((c) => typeof c === 'string' ? c : (c.name || c.collection));
  else if (collections && Array.isArray(collections.collections)) names = collections.collections.map((c) => typeof c === 'string' ? c : (c.name || c.collection));
  else throw new Error(`assertNoTestResidue: unexpected getCollections() shape — re-check the installed client's collectionList contract before claiming zero residue.`);
  return names.filter((n) => typeof n === 'string' && n.indexOf(prefix) === 0);
}

// ---------------------------------------------------------------------------
// CLI boundary (NOT pure): env overrides are read HERE only (MEM072). Non-integer
// values fall back to the default with a loud, greppable WARN rather than being
// silently parseInt-parsed (parseInt('2000abc') === 2000 would quietly disagree).
// ---------------------------------------------------------------------------
function readMinPointsFromEnvironment() {
  const raw = process.env.QDRANT_MIN_POINTS;
  if (raw === undefined) return DEFAULT_MIN_POINTS;
  const trimmed = String(raw).trim();
  if (/^-?\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  process.stdout.write(`[benchmark] WARN QDRANT_MIN_POINTS="${raw}" is not an integer — falling back to min=${DEFAULT_MIN_POINTS}\n`);
  return DEFAULT_MIN_POINTS;
}
function readMaxProbesFromEnvironment() {
  const raw = process.env.QDRANT_BENCH_MAX_PROBES;
  if (raw === undefined) return BENCH_MAX_PROBES;
  const trimmed = String(raw).trim();
  if (/^-?\d+$/.test(trimmed) && parseInt(trimmed, 10) >= 1) return parseInt(trimmed, 10);
  process.stdout.write(`[benchmark] WARN QDRANT_BENCH_MAX_PROBES="${raw}" is not a positive integer — falling back to max=${BENCH_MAX_PROBES}\n`);
  return BENCH_MAX_PROBES;
}

async function cliMain() {
  try {
    const minPoints = readMinPointsFromEnvironment();
    const maxProbes = readMaxProbesFromEnvironment();

    // Source of truth = the project .mcp.json at cwd (D029; zero arguments).
    const config = await resolveProjectConfig();
    const client = new QdrantClient({ url: config.url });

    // Capture + fingerprint through the S02 engine — read-only on the live collection.
    const captured = await captureCollection(client, config.collection);
    const fingerprint = computeFingerprint(captured.info, captured.points);
    process.stdout.write(
      `[snapshot] collection=${config.collection}\n` +
      `[snapshot] points=${fingerprint.pointsCount}\n` +
      `${formatFingerprintLine(fingerprint)}\n`
    );

    // The copy config is derived from the LIVE collection's own config — never a hardcoded vector spec.
    const info = captured.info && captured.info.config ? captured.info.config : (captured.info && captured.info.result ? captured.info.result.config : null);
    const baseVectorsConfig = info && info.params ? info.params.vectors : null;
    if (!baseVectorsConfig) {
      throw new Error(`BENCHMARK CONFIG ERROR: getCollection returned no params.vectors for '${config.collection}' — cannot mirror the live vector config`);
    }

    // Declared-vs-actual quantization from live server truth (the collection's own state, not a claim).
    const actual = await probeActualQuantization(config.url, config.collection);
    const declaredStr = formatQuantState(config.declared.mode, config.declared.turboBits);
    const actualStr = actual.quantized ? formatQuantState('turbo', actual.turboBits) : 'none';

    // Guard evaluated BEFORE the benchmark line so placement is probed only when the
    // run is allowed to create collections — the below-min refusal creates ZERO collections.
    const guard = evaluateGuardrail(fingerprint.pointsCount, minPoints);
    let placementText;
    if (guard.ok) {
      // Empirical placement probe (one disposable copy, deleted in the finally below) —
      // printed, never assumed; the three-setting loop rediscovers per-setting placement itself.
      let placementError = null;
      try {
        const label = await probeAcceptedPlacement(client, PROBE_COLLECTION, baseVectorsConfig, SETTINGS[1]);
        placementText = label;
      } catch (err) {
        placementError = String(err && err.message || String(err));
        placementText = 'NONE ACCEPTED — ' + placementError;
      } finally {
        // The probe copy is deleted whether or not its creation succeeded.
        try {
          await client.deleteCollection(PROBE_COLLECTION);
        } catch (err) {
          process.stdout.write(`CLEANUP WARNING: could not delete ${PROBE_COLLECTION}: ${String(err && err.message || String(err))} — residue check will catch leftovers.\n`);
        }
      }
    } else {
      placementText = 'unprobed-under-guard (no collections created below min)';
    }
    void guard; // used again below; kept for clarity of flow

    process.stdout.write(`[benchmark] declared=${declaredStr} actual=${actualStr} placement=${placementText}\n`);

    if (!guard.ok) {
      // Deliberate refusal (exit 2): the snapshot exists but cannot support a quality claim.
      // Zero collections created; no BENCH rows printed; no quality claim made.
      process.stdout.write(
        `[benchmark] GUARD below-min: points=${fingerprint.pointsCount} < min=${guard.minPoints} — no quality claim made, zero collections created\n`
      );
      process.exitCode = 2;
      return;
    }
    process.stdout.write(`[benchmark] guard=pass min=${guard.minPoints}\n`);

    // Above-min path (today's 287-point collection never reaches this; at M003's end
    // the real project collection does): three measured rows on the REAL snapshot.
    const rows = await runBenchmarkSettings(client, captured.points, baseVectorsConfig, { maxProbes: maxProbes, k: TOP_K });
    assertRowsCoverSettings(rows);
    for (const row of rows) process.stdout.write(`${formatBenchRow(row)}\n`);
    process.stdout.write(
      `[benchmark] placement note: accepted placements per setting were discovered empirically during copy creation (printed above in the probe line; per-setting rows reuse the same order)\n`
    );

    // Zero-residue self-check (mirrors the shipped cleanup-test discipline).
    const leftover = assertNoTestResidue(await client.getCollections());
    if (leftover.length > 0) {
      process.stdout.write('CLEANUP CHECK FAILED: gsd_test_* collections remain: ' + leftover.join(', ') + '\n');
      process.exitCode = 1;
      return;
    }
    process.stdout.write('CLEANUP CHECK: no gsd_test_* collection residue remains.\n');
    process.exitCode = 0;
  } catch (err) {
    // Loud actionable failure; exit 1 stays distinct from the guardrail exit 2 so a
    // branch never mistakes a connection failure for "collection too small".
    const detail = String(err && err.message || String(err));
    const cause = err && err.cause ? ' | cause: ' + String((err.cause && err.cause.message) || String(err.cause)) : '';
    process.stdout.write(`BENCHMARK ERROR (fatal): ${detail}${cause}\n`);
    if (err && err.stack) {
      const frames = String(err.stack).split('\n').filter((l) => l.includes(' at ')).slice(0, 5);
      if (frames.length > 0) process.stdout.write(frames.join('\n') + '\n');
    }
    process.exitCode = 1;
  }
}

if (require.main === module) {
  cliMain();
}

module.exports = {
  runBenchmarkSettings,
  buildMergedVectorsConfig,
  probeAcceptedPlacement,
  selectProbeIds,
  exactTopK,
  annRecallFromRows,
  formatBenchRow,
  assertRowsCoverSettings,
  assertNoTestResidue,
  SETTINGS,
  BENCH_MAX_PROBES,
  COLLECTION_PREFIX,
  TOP_K,
};
