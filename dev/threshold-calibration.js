'use strict';

/*
 * dev/threshold-calibration.js — threshold calibration v2 on the snapshot engine
 * (M003/S04, S04-T1; the D033 v2 contract).
 *
 * Public interface (zero-argument CLI, D029/D033 — the target resolves through the
 * S01 resolver, NEVER through a positional/flag argument):
 *   node dev/threshold-calibration.js [--sensitivity]
 *   QDRANT_MIN_POINTS env overrides the guardrail min (default 2000) — read ONLY
 *   here at the CLI boundary, never inside a pure core (same ownership as S02's
 *   snapshot-capture CLI).
 *
 * Stable import contract (pure cores for S04-T2's offline suite — drive them with
 * synthetic captured-point objects, no server, no model):
 *   tokenizeContent(content)                    -> lowercased word tokens (punctuation stripped)
 *   buildAutoQueries(points, opts?)             -> deterministic two-class auto-query plans:
 *       self class        = first SELF_CAP points by numeric-sorted BigInt id — query is the
 *                           point's OWN stored vector (the captured named-vector shape is
 *                           reused verbatim, no hardcoded vector-name literal), label = its own
 *                           payload source.
 *       adversarial class = candidates in ascending id order, each paired with the cross-file
 *                           chunk whose token overlap is strictly positive and maximal (ties
 *                           break id-ascending), label = that OTHER file's source; capped so
 *                           total = AUTO_QUERY_TOTAL.
 *   applyThresholdPipeline(rawHits, cfg)        -> shipped-pipeline replica (primary filter ->
 *                                   fallback retry when < min_passes -> score sort -> top-limit
 *                                   slice -> group_size re-cap); same logic as v1, unchanged.
 *   classifyBands(topScores)                    -> histogram: below-fallback / gray 0.3–0.7 /
 *                                   above-primary (gray bounds INCLUSIVE).
 *   summarizeGates(perQuery, cfg) + formatGatesLine(gates) -> "CALIBRATION GATES" line,
 *                                   fired@count vs never for each gate.
 *   evaluateSensitivityProof(variantRows)       -> throws the named hard-fail when no two
 *                                   variants differ in adversarial-hits (the reframed gray-band
 *                                   proof, D033).
 *   validateThresholdConfig(cfg)                -> pure: returns a list of v2-config error
 *                                   strings (missing REQUIRED_KEYS named; legacy keys collection/
 *                                   qdrant_url rejected as UNKNOWN keys).
 *   toSearchVector(namedVector, id?)            -> { name, vector } decomposed from the
 *                                   captured named-vector object (no name literal anywhere).
 *   constants: SELF_CAP, AUTO_QUERY_TOTAL, AUTO_QUERY_MIN, GRAY_LOW, GRAY_HIGH,
 *              REQUIRED_KEYS, NUMERIC_KEYS.
 *
 * What v2 measures (D033; v1's model-load + shared-corpus evidence base retired —
 * there is no model, no corpus module, no hand-authored query set in this file): the
 * THRESHOLD PLUMBING on the REAL project snapshot. Capture/fingerprint/guardrail run
 * through the S02 snapshot engine (read-only: getCollection + scroll + queryGroups,
 * zero writes, zero new collections — there is nothing to clean up). Queries are
 * deterministic AUTO-QUERIES derived from the captured points themselves under the
 * fingerprint, so the same snapshot always yields the same query plans. Each query
 * goes through the shipped pipeline replica against the LIVE collection (group_by
 * 'source' — the exact surface src/cli.js measures, untouched by this tool).
 *
 * Report channel (machine-greppable; exit-code contract identical to S02/S03 so
 * downstream branching is uniform):
 *   [snapshot] collection= / [snapshot] points= / [snapshot] fingerprint …   (BEFORE any query)
 *   [calibration] guard=pass min=…  OR  [calibration] GUARD below-min: points=… < min=… (exit 2,
 *       zero searches, zero quality claim)
 *   [calibration] declared=… actual=… (informational declared-vs-actual quantization context —
 *       threshold measurement is quantization-independent: no model, scores read as-is)
 *   CALIBRATION SCOPE / QUERY <n> | class=self|adversarial | expected=… | raw N | primary-pass N
 *       | fallback-retry yes|no | returned <sources> | top-score x.xxxx | hit YES|NO per query
 *   CALIBRATION GATES / CALIBRATION BANDS / CALIBRATION SCORE (found/total)
 *   --sensitivity: SENSITIVITY <label> | score x.xx | adversarial-hits N per sweep variant,
 *       re-evaluating the SAME held-out raw hit lists (no re-query), then the proof line.
 *       The sweep brackets the observable range from both sides: threshold variants move the
 *       filter, and the limit-1/limit-0 variants move the FINAL LIST (limit 0 empties it
 *       deterministically, limit 1 truncates it) — so on a duplicate-heavy snapshot where
 *       every top score sits at the 1.0 ceiling and thresholds cannot move anything, the
 *       adversarial class still moves through the truncation axis and the proof is honest.
 *       limit 0 is legal per validateThresholdConfig (non-negative finite, no upper bound).
 *       The raw-contamination bracket (raw_contamination: true) makes the proof deterministic
 *       on tie-ceiling snapshots: its adversarial hit count is read from the held-out RAW
 *       hit lists BEFORE pipeline filtering (raw hits whose source ≠ the query's expected
 *       cross-file label). That count cannot collapse to 0 — the query vector is the
 *       candidate's OWN stored vector, so the candidate's own file is always present in raw
 *       at the 1.0 ceiling and an adversarial label is by construction a DIFFERENT file.
 *       Server tie ordering is irrelevant on this axis, so movement is guaranteed run-to-run;
 *       the final-list hit axis stays luck-dependent (which is why limit-0 still gives 0).
 *   Exit codes: 0 = measured | 1 = actionable error (config, inputs, proof failure, server)
 *   | 2 = deliberate below-min guardrail. Distinct codes so a branch never mistakes a
 *   connection failure for "collection too small".
 *
 * Failure modes (loud, never silent — nonzero exit, no partial quality claim):
 *   - .mcp.json absent/invalid          -> the resolver's own actionable Error, exit 1
 *   - dead server / queryGroups failure -> "[calibration] ERROR: … | cause: …", exit 1
 *   - collection absent                 -> captureCollection's "does not exist", exit 1
 *   - snapshot != declared              -> captureCollection's completeness guard, exit 1
 *   - thresholds JSON malformed / incomplete / v2-unknown keys (collection, qdrant_url)
 *                                       -> "CALIBRATION CONFIG ERROR" naming every key, exit 1
 *   - fewer than AUTO_QUERY_MIN auto-queries buildable from the snapshot
 *                                       -> "CALIBRATION INPUTS: … (actual counts reported
 *                                          truthfully) …", exit 1 (no score printed)
 *   - every sweep variant scores the adversarial class identically
 *                                       -> evaluateSensitivityProof throws "SENSITIVITY PROOF
 *                                          FAILED", exit 1 — refusing to claim sensitivity
 *   - unexpected queryGroups shape      -> "CALIBRATION SERVER ERROR" naming the shape, exit 1
 *
 * Zero src/ or test/ changes; no shipped-surface (src/, MCP, CLI search) logging touched.
 */

const fs = require('node:fs');
const { join } = require('path');

// S01 source of truth (resolve the live target; declared-vs-actual context only) — imported unmodified.
const { resolveProjectConfig, probeActualQuantization, formatQuantState } = require('./mcp-config-resolver.js');
// S02 snapshot engine (capture/fingerprint/guardrail/format) — imported unmodified.
const { captureCollection, computeFingerprint, evaluateGuardrail, formatFingerprintLine } = require('./snapshot-capture.js');

const { QdrantClient } = require('@qdrant/js-client-rest');

const SELF_CAP = 15;          // self-class auto-queries: first N points by numeric-sorted BigInt id
const AUTO_QUERY_TOTAL = 40;  // total auto-query budget per run (caps the request count regardless of N)
const AUTO_QUERY_MIN = 30;    // below this many buildable queries the run reports counts and refuses (exit 1)
const GRAY_LOW = 0.3;         // gray-band lower bound (INCLUSIVE) — mirrors the shipped fallback default
const GRAY_HIGH = 0.7;        // gray-band upper bound (INCLUSIVE) — mirrors the shipped primary default
const DEFAULT_MIN_POINTS = 2000; // guardrail default; the QDRANT_MIN_POINTS override is read ONLY at the CLI boundary

// ---------------------------------------------------------------------------
// Canonical numeric point id — BigInt form so a number and its string form sort
// identically (same convention as S02's fingerprint core; non-numeric ids make
// BigInt() throw and the TypeError surfaces verbatim, as documented above).
// ---------------------------------------------------------------------------
function canonicalizePointId(rawId) {
  if (typeof rawId === 'string' && /^[0-9]+$/.test(rawId)) return rawId;
  const asBigInt = BigInt(rawId);
  if (asBigInt < 0) throw new Error(`canonicalizePointId: negative id ${asBigInt} — Qdrant numeric ids are unsigned uint64`);
  return asBigInt.toString();
}

function comparePointIds(a, b) {
  const ba = BigInt(a), bb = BigInt(b);
  return ba < bb ? -1 : ba > bb ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Token core (pure): content payload -> lowercased word tokens. Everything that
// is not [a-z0-9_] is a separator, so punctuation and markup are stripped and the
// token multiset is deterministic for fixed input.
// ---------------------------------------------------------------------------
function tokenizeContent(content) {
  if (content === undefined || content === null) return [];
  const text = String(content).toLowerCase();
  const matches = text.match(/[a-z0-9_]+/g);
  return matches ? matches : [];
}

// ---------------------------------------------------------------------------
// Named-vector shape helper (pure): captured points carry vectors as named-vector
// OBJECTS ({"<name>": [...]}); decompose the single named entry WITHOUT ever
// spelling the name. Returns null when the point carries no usable single named
// float vector (such points are skipped by buildAutoQueries, loudly counted by the
// INPUTS line when that makes the query budget unbuildable).
// ---------------------------------------------------------------------------
function namedVectorShape(namedVector) {
  if (!namedVector || typeof namedVector !== 'object' || Array.isArray(namedVector)) return null;
  const keys = Object.keys(namedVector);
  if (keys.length !== 1) return null;
  const vector = namedVector[keys[0]];
  if (!Array.isArray(vector) || vector.length === 0) return null;
  for (const component of vector) {
    if (!Number.isFinite(Number(component))) return null;
  }
  return { name: keys[0], vector: vector };
}

// Search-body form for client.queryGroups: { name, vector } from the captured
// named-vector object verbatim. Throws when the shape is unusable — the caller's
// boundary turns that into the loud INPUTS/SERVER error, never a silent skip.
function toSearchVector(namedVector, contextId) {
  const shape = namedVectorShape(namedVector);
  if (!shape) {
    throw new Error(`CALIBRATION INPUT ERROR: point ${contextId === undefined ? '(unknown id)' : "'" + canonicalizePointId(contextId) + "'"} carries no usable single named float vector — cannot build a verbatim query from the captured shape`);
  }
  return { name: shape.name, vector: shape.vector };
}

// ---------------------------------------------------------------------------
// Deterministic two-class auto-query builder (pure). Same captured points =>
// byte-identical plans every run (self: numeric-sorted BigInt ids; adversarial:
// strictly-positive maximal cross-file token overlap, ties id-ascending). Vectors
// are the CAPTURED named-vector objects reused by reference — no reshape, no
// hardcoded vector name, nothing re-embedded.
// opts: { selfCap?, totalCap? } — defaults to SELF_CAP / AUTO_QUERY_TOTAL.
// ---------------------------------------------------------------------------
function buildAutoQueries(points, opts) {
  if (!Array.isArray(points)) throw new Error('buildAutoQueries: points must be an array of captured point objects');
  const selfCap = opts && Number.isInteger(opts.selfCap) ? Number(opts.selfCap) : SELF_CAP;
  const totalCap = opts && Number.isInteger(opts.totalCap) ? Number(opts.totalCap) : AUTO_QUERY_TOTAL;
  if (selfCap < 0 || totalCap < 1) throw new Error('buildAutoQueries: selfCap must be >= 0 and totalCap >= 1');

  const sorted = points.slice().sort((a, b) => comparePointIds(a.id, b.id));
  const tokenSets = sorted.map((p) => new Set(tokenizeContent(p && p.payload ? p.payload.content : '')));
  const sources = sorted.map((p) => p && p.payload && p.payload.source != null ? String(p.payload.source) : '');

  const plans = [];
  // Self class: first selfCap points (by id asc) with a usable vector + a named source.
  for (let i = 0; i < sorted.length && plans.length < selfCap; i += 1) {
    if (!sources[i]) continue;
    if (!namedVectorShape(sorted[i] && sorted[i].vector)) continue;
    plans.push({
      class: 'self',
      expectedSource: sources[i],
      candidateId: canonicalizePointId(sorted[i].id),
      vector: sorted[i].vector, // the captured named-vector object, verbatim
    });
  }
  // Adversarial class: candidates in ascending id order, each paired with the cross-file
  // chunk whose distinct-token overlap is strictly positive and maximal. Iteration order is
  // id-ascending and only STRICTLY greater overlaps win — so ties break id-ascending.
  for (let i = 0; i < sorted.length && plans.length < totalCap; i += 1) {
    const candidateTokens = tokenSets[i];
    if (!sources[i] || candidateTokens.size === 0) continue;
    if (!namedVectorShape(sorted[i] && sorted[i].vector)) continue;
    let bestSource = null;
    let bestOverlap = 0;
    for (let j = 0; j < sorted.length; j += 1) {
      if (j === i) continue;
      if (!sources[j] || sources[j] === sources[i] || tokenSets[j].size === 0) continue;
      const overlap = countDistinctTokenOverlap(candidateTokens, tokenSets[j]);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestSource = sources[j];
      }
    }
    if (!bestSource) continue;
    plans.push({
      class: 'adversarial',
      expectedSource: bestSource,
      candidateId: canonicalizePointId(sorted[i].id),
      vector: sorted[i].vector,
    });
  }
  return plans;
}

// Distinct-token intersection size — iterate the smaller set (pure).
function countDistinctTokenOverlap(setA, setB) {
  const small = setA.size <= setB.size ? setA : setB;
  const large = setA.size <= setB.size ? setB : setA;
  let count = 0;
  for (const token of small) if (large.has(token)) count += 1;
  return count;
}

// ---------------------------------------------------------------------------
// Shared sort for flattened group hits (same deterministic tie-break as v1: score
// desc, then source lexicographic, then chunkIndex numeric).
// ---------------------------------------------------------------------------
function sortRawHits(hits) {
  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const src = String(a.payload.source).localeCompare(String(b.payload.source));
    if (src !== 0) return src;
    return Number(a.payload.chunkIndex) - Number(b.payload.chunkIndex);
  });
  return hits;
}

// ---------------------------------------------------------------------------
// Pipeline replica of src/cli.js:884-925 (v1 logic REUSED verbatim): primary-threshold
// filter -> retry at fallback when < min_passes results pass -> score sort -> top-limit
// slice -> group by file with group_size (defensive re-cap; grouping already ran
// server-side). The final list is what golden/auto-hit scoring checks.
// ---------------------------------------------------------------------------
function applyThresholdPipeline(rawHits, cfg) {
  let passed = rawHits.filter((h) => h.score >= cfg.primary_threshold);
  const primaryCount = passed.length;
  let usedFallback = false;
  if (passed.length < cfg.min_passes && rawHits.length > 0) {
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
// Gate summary (pure): for each gate, COUNT the queries where it actually fired
// (primary filter passing >= 1 hit; fallback retry taken; min-passes condition
// engaged i.e. primaryCount < min_passes with raw hits present). formatGatesLine
// renders fired@N vs never — the CALIBRATION GATES declaration.
// ---------------------------------------------------------------------------
function summarizeGates(perQuery, cfg) {
  if (!Array.isArray(perQuery)) throw new Error('summarizeGates: perQuery must be an array of { primaryCount, usedFallback, totalResults } rows');
  const gates = { queries: perQuery.length, primaryFilterFired: 0, fallbackRetryFired: 0, minPassesEngaged: 0 };
  for (const row of perQuery) {
    if (row.primaryCount > 0) gates.primaryFilterFired += 1;
    if (row.usedFallback) gates.fallbackRetryFired += 1;
    if (row.primaryCount < cfg.min_passes && row.totalResults > 0) gates.minPassesEngaged += 1;
  }
  return gates;
}

function formatGatesLine(gates) {
  const render = (count) => count > 0 ? 'fired@' + count : 'never';
  return 'CALIBRATION GATES primary-filter ' + render(gates.primaryFilterFired) +
    ' | fallback-retry ' + render(gates.fallbackRetryFired) +
    ' | min-passes ' + render(gates.minPassesEngaged);
}

// ---------------------------------------------------------------------------
// Band histogram (pure): below-fallback (< GRAY_LOW) / gray [GRAY_LOW, GRAY_HIGH]
// INCLUSIVE both bounds / above-primary (> GRAY_HIGH). The bands describe WHERE the
// per-query top scores actually sit — the gray band is the only region where moving
// the thresholds can change outcomes, i.e. where the sensitivity claim is meaningful.
// ---------------------------------------------------------------------------
function classifyBands(topScores) {
  const bands = { belowFallback: 0, gray: 0, abovePrimary: 0 };
  for (const raw of topScores) {
    const s = Number(raw);
    if (!Number.isFinite(s)) throw new Error('classifyBands: non-numeric top-score ' + raw);
    if (s >= GRAY_LOW && s <= GRAY_HIGH) bands.gray += 1;
    else if (s < GRAY_LOW) bands.belowFallback += 1;
    else bands.abovePrimary += 1;
  }
  return bands;
}

// ---------------------------------------------------------------------------
// Sensitivity proof (pure, D033-reframed): the v1 proof compared TOTAL scores; v2
// compares the ADVERSARIAL-CLASS hit counts — the class that exists ONLY because
// cross-file overlap puts those hits in the gray band. No two variants differing in
// adversarial-hits => the thresholds JSON moves nothing observable => hard named
// throw (the CLI surfaces it loudly and exits nonzero; cleanup-safe trivially since
// v2 never creates anything).
// ---------------------------------------------------------------------------
function evaluateSensitivityProof(variantRows) {
  if (!Array.isArray(variantRows) || variantRows.length === 0) {
    throw new Error('SENSITIVITY PROOF FAILED: no variant rows to prove against — refusing to claim calibration sensitivity.');
  }
  const values = variantRows.map((row) => Number(row.adversarialHits));
  const distinct = new Set(values);
  if (distinct.size <= 1) {
    throw new Error('SENSITIVITY PROOF FAILED: no two sweep variants differ in adversarial-hits — the thresholds JSON does not move the adversarial class across the gray band; refusing to claim calibration sensitivity.');
  }
  return { variants: variantRows.length, distinct: distinct.size };
}

// ---------------------------------------------------------------------------
// Sensitivity variant engine (pure): one row per sweep variant, computed from the
// held-out raw hit lists (heldOut entries {plan, raw}) — never a re-query.
//   * plain variants -> shipped-pipeline semantics: the variant's merged config runs
//     applyThresholdPipeline over each raw list; a query counts as a hit when the final
//     list contains its expected source; adversarialHits counts the adversarial class.
//   * raw_contamination: true variants -> the deterministic raw-level bracket: an
//     adversarial query counts as a hit when its RAW list contains a hit whose source ≠
//     its expected label (cross-file contamination BEFORE pipeline filtering). This is
//     membership- and ordering-independent: the candidate's own file is always in raw at
//     the 1.0 ceiling and an adversarial label is a different file by construction — so
//     on a duplicate-heavy snapshot, where the final-list axis is pure tie-ordering luck,
//     this bracket guarantees a non-zero value and the proof never collapses to one value.
// ---------------------------------------------------------------------------
function buildVariantRows(heldOut, sweep, baseConfig) {
  if (!Array.isArray(heldOut)) throw new Error('buildVariantRows: heldOut must be an array of {plan, raw} entries');
  if (!Array.isArray(sweep) || sweep.length === 0) throw new Error('buildVariantRows: sweep must be a non-empty array');
  const rows = [];
  for (const variant of sweep) {
    const merged = Object.assign({}, baseConfig);
    for (const key of Object.keys(variant)) {
      if (key !== 'label' && key !== 'raw_contamination') merged[key] = variant[key];
    }
    let totalHits = 0;
    let adversarialHits = 0;
    if (variant.raw_contamination === true) {
      for (const entry of heldOut) {
        if (entry.plan.class !== 'adversarial') continue;
        if (entry.raw.some((h) => String(h.payload.source) !== entry.plan.expectedSource)) adversarialHits += 1;
      }
      totalHits = adversarialHits; // the raw bracket scores the adversarial class directly
    } else {
      for (const entry of heldOut) {
        const r = applyThresholdPipeline(entry.raw, merged);
        const variantSources = r.finalList.map((h) => String(h.payload.source));
        if (variantSources.includes(entry.plan.expectedSource)) {
          totalHits += 1;
          if (entry.plan.class === 'adversarial') adversarialHits += 1;
        }
      }
    }
    rows.push({ label: variant.label || '(unlabeled)', score: totalHits / heldOut.length, adversarialHits });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Threshold config validation (pure, v2 contract). REQUIRED_KEYS is the seven tuning
// fields ONLY — 'collection' and 'qdrant_url' are NOT legal in v2 (the target comes
// from the resolver, D033) and are rejected as UNKNOWN keys, named loudly. Returns
// the list of error strings; empty list = valid. The CLI prints them in v1's loud
// shape; the offline suite drives this directly.
// ---------------------------------------------------------------------------
const REQUIRED_KEYS = ['primary_threshold', 'fallback_threshold', 'min_passes', 'limit', 'group_size', 'group_scan_limit', 'sensitivity_sweep'];
const NUMERIC_KEYS = ['primary_threshold', 'fallback_threshold', 'min_passes', 'limit', 'group_size', 'group_scan_limit'];

function validateThresholdConfig(cfg) {
  const errors = [];
  if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) {
    errors.push('thresholds config must be a JSON object');
    return errors;
  }
  const missing = REQUIRED_KEYS.filter((k) => !(k in cfg));
  if (missing.length > 0) {
    errors.push('missing required keys: ' + missing.join(', '));
  }
  const unknown = Object.keys(cfg).filter((k) => !REQUIRED_KEYS.includes(k));
  if (unknown.length > 0) {
    errors.push('unknown keys (v2 contract): ' + unknown.join(', ') + ' — v2 resolves url/collection via mcp-config-resolver.js; the thresholds JSON carries numeric tuning ONLY');
  }
  for (const key of NUMERIC_KEYS) {
    if (!(key in cfg)) continue;
    const v = cfg[key];
    if (typeof v !== 'number' || !isFinite(v) || v < 0) {
      errors.push('key "' + key + '" must be a non-negative finite number, got ' + JSON.stringify(v));
    }
  }
  if ('sensitivity_sweep' in cfg) {
    const sweep = cfg.sensitivity_sweep;
    if (!Array.isArray(sweep) || sweep.length === 0) {
      errors.push('sensitivity_sweep must be a non-empty array');
    } else {
      for (const variant of sweep) {
        if (typeof variant !== 'object' || variant === null || Array.isArray(variant)) {
          errors.push('sweep variant must be an object with a label and numeric overrides, got ' + JSON.stringify(variant));
          continue;
        }
        const bad = Object.keys(variant).filter((k) => k !== 'label' && k !== 'raw_contamination' && !NUMERIC_KEYS.includes(k));
        if (bad.length > 0) {
          errors.push('sweep variant "' + (variant.label || '(unlabeled)') + '" uses unknown keys: ' + bad.join(', '));
        }
        for (const key of Object.keys(variant)) {
          if (key === 'raw_contamination') {
            if (typeof variant[key] !== 'boolean') {
              errors.push('sweep variant "' + (variant.label || '(unlabeled)') + '" key "raw_contamination" must be a boolean, got ' + JSON.stringify(variant[key]));
            }
            continue;
          }
          if (key === 'label' || !NUMERIC_KEYS.includes(key)) continue;
          const v = variant[key];
          if (typeof v !== 'number' || !isFinite(v) || v < 0) {
            errors.push('sweep variant "' + (variant.label || '(unlabeled)') + '" key "' + key + '" must be a non-negative finite number, got ' + JSON.stringify(v));
          }
        }
      }
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// CLI boundary (NOT pure): zero positional/collect arguments (D029/D033); --sensitivity
// is the ONLY flag. QDRANT_MIN_POINTS is read HERE, never inside a pure core (same
// ownership discipline as S02's CLI). Non-integers fall back to the default with a
// loud, greppable WARN rather than being silently parseInt-parsed.
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  let sensitivity = false;
  for (const arg of argv) {
    if (arg === '--sensitivity') {
      sensitivity = true;
    } else {
      // Zero-argument interface: anything besides --sensitivity is refused with the
      // current usage string (no --thresholds path override in v2 — the file beside
      // this script is the config, the resolver is the target).
      process.stdout.write('usage: node dev/threshold-calibration.js [--sensitivity]  (QDRANT_MIN_POINTS env overrides the guardrail min)\n');
      process.exit(1);
    }
  }
  return { sensitivity };
}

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
  const errors = validateThresholdConfig(cfg);
  if (errors.length > 0) {
    for (const message of errors) process.stdout.write('CALIBRATION CONFIG ERROR: ' + message + '\n');
    process.exit(1);
  }
  return cfg;
}

function readMinPointsFromEnvironment() {
  const raw = process.env.QDRANT_MIN_POINTS;
  if (raw === undefined) return DEFAULT_MIN_POINTS;
  const trimmed = String(raw).trim();
  if (/^-?\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  process.stdout.write(
    `[calibration] WARN QDRANT_MIN_POINTS="${raw}" is not an integer` +
      ` — falling back to min=${DEFAULT_MIN_POINTS}\n`
  );
  return DEFAULT_MIN_POINTS;
}

async function cliMain() {
  try {
    const args = parseArgs(process.argv.slice(2));
    const cfg = loadThresholdConfig(join(__dirname, 'calibration-thresholds.json'));
    const minPoints = readMinPointsFromEnvironment();

    // Source of truth = the project .mcp.json at cwd (D029; zero arguments).
    const config = await resolveProjectConfig();
    const client = new QdrantClient({ url: config.url });

    // Capture + fingerprint through the S02 engine — READ-ONLY: getCollection + scroll
    // only, before any query; zero writes, zero new collections, nothing to clean up.
    const captured = await captureCollection(client, config.collection);
    const fingerprint = computeFingerprint(captured.info, captured.points);
    process.stdout.write(
      `[snapshot] collection=${config.collection}\n` +
        `[snapshot] points=${fingerprint.pointsCount}\n` +
        `${formatFingerprintLine(fingerprint)}\n`
    );

    // Guard evaluated BEFORE any query: the below-min refusal runs ZERO searches,
    // claims NO quality, and exits 2 — distinct from errors (exit 1) so downstream
    // branches never mistake a connection failure for "collection too small".
    const guard = evaluateGuardrail(fingerprint.pointsCount, minPoints);
    if (!guard.ok) {
      process.stdout.write(
        `[calibration] GUARD below-min: points=${fingerprint.pointsCount} < min=${guard.minPoints} — zero searches run, no quality claim made\n`
      );
      process.exitCode = 2;
      return;
    }
    process.stdout.write(`[calibration] guard=pass min=${guard.minPoints}\n`);

    // Declared-vs-actual quantization is INFORMATIONAL context only — v2's measurement
    // is quantization-independent (no model, no re-embedding; scores are read as-is from
    // the live collection). A probe failure never fails the run: the capture path above
    // already proved the collection exists.
    const declaredStr = formatQuantState(config.declared.mode, config.declared.turboBits);
    let actualStr = 'unprobed';
    try {
      const actual = await probeActualQuantization(config.url, config.collection);
      actualStr = actual.quantized ? formatQuantState('turbo', actual.turboBits) : 'none';
    } catch (probeErr) {
      void probeErr;
    }
    process.stdout.write(
      `[calibration] declared=${declaredStr} actual=${actualStr} — informational: threshold measurement is quantization-independent (model-free)\n`
    );

    // Deterministic two-class auto-queries from the captured points (pure, fingerprint-
    // stable). Fewer than AUTO_QUERY_MIN buildable => report the ACTUAL counts truthfully
    // and refuse (exit 1) — no partial score.
    const plans = buildAutoQueries(captured.points);
    const selfCount = plans.filter((p) => p.class === 'self').length;
    const advCount = plans.length - selfCount;
    if (plans.length < AUTO_QUERY_MIN) {
      process.stdout.write(
        'CALIBRATION INPUTS: built ' + plans.length + ' auto-queries (self ' + selfCount +
          ' / adversarial ' + advCount + ') < minimum ' + AUTO_QUERY_MIN +
          ' from ' + captured.points.length + ' captured points — reporting the actual count truthfully; refusing to score.\n'
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      'CALIBRATION SCOPE: snapshot-derived auto queries on ' + captured.points.length + ' real points — self ' + selfCount +
        ' + adversarial ' + advCount + ' = ' + plans.length + ' queries (caps: self=' + SELF_CAP +
        ' total=' + AUTO_QUERY_TOTAL + ') through the shipped pipeline replica, read-only on the live collection; model-free, zero mutation.\n'
    );

    // Per-query pipeline replica against the LIVE collection (queryGroups group_by 'source'
    // — the exact shipped search surface). Raw hit lists are held out so --sensitivity can
    // re-evaluate every sweep variant WITHOUT re-querying.
    const heldOut = [];
    const perQuery = [];
    const topScores = [];
    let foundCount = 0;
    for (let i = 0; i < plans.length; i += 1) {
      const plan = plans[i];
      const searchVector = toSearchVector(plan.vector, plan.candidateId);
      const grouped = await client.queryGroups(config.collection, {
        vector: { name: searchVector.name, vector: searchVector.vector },
        group_by: 'source',
        group_size: Number(cfg.group_size),
        limit: Number(cfg.group_scan_limit),
        with_payload: true,
      });
      if (!grouped || !Array.isArray(grouped.groups)) {
        throw new Error(`CALIBRATION SERVER ERROR: queryGroups returned an unexpected, non-enumerable shape for '${config.collection}' — re-check the installed client's GroupResult contract before measuring.`);
      }
      let raw = [];
      for (const group of grouped.groups) {
        if (!group || !Array.isArray(group.hits)) {
          throw new Error(`CALIBRATION SERVER ERROR: a group in queryGroups' result carried no hits array for '${config.collection}' — unexpected GroupResult shape.`);
        }
        raw = raw.concat(group.hits);
      }
      raw = sortRawHits(raw);

      const result = applyThresholdPipeline(raw, cfg);
      const sources = result.finalList.map((h) => String(h.payload.source));
      const found = sources.includes(plan.expectedSource);
      if (found) foundCount += 1;
      const topScore = raw.length > 0 ? raw[0].score : 0;
      topScores.push(topScore);
      perQuery.push({ primaryCount: result.primaryCount, usedFallback: result.usedFallback, totalResults: raw.length });
      heldOut.push({ plan, raw });

      process.stdout.write(
        'QUERY ' + i +
          ' | class=' + plan.class +
          ' | expected=' + plan.expectedSource +
          ' | raw ' + raw.length +
          ' | primary-pass ' + result.primaryCount +
          ' | fallback-retry ' + (result.usedFallback ? 'yes' : 'no') +
          ' | returned ' + sources.join(',') +
          ' | top-score ' + topScore.toFixed(4) +
          ' | hit ' + (found ? 'YES' : 'NO') + '\n'
      );
    }

    // Declared gates + band histogram + score — the measured run, fully machine-greppable.
    process.stdout.write(formatGatesLine(summarizeGates(perQuery, cfg)) + '\n');
    const bands = classifyBands(topScores);
    process.stdout.write(
      'CALIBRATION BANDS below-fallback ' + bands.belowFallback +
        ' | gray ' + bands.gray + ' (top-scores in [' + GRAY_LOW.toFixed(2) + ', ' + GRAY_HIGH.toFixed(2) + '])' +
        ' | above-primary ' + bands.abovePrimary +
        ' | sampled ' + topScores.length + '\n'
    );
    process.stdout.write('CALIBRATION SCORE: ' + (foundCount / plans.length).toFixed(2) + ' (' + foundCount + '/' + plans.length + ')\n');

    if (args.sensitivity) {
      // Re-evaluate the SAME held-out raw lists at each sweep variant — no re-query, no
      // re-embedding. The proof (D033-reframed): the adversarial class exists ONLY in the
      // gray band, so moving the thresholds must move ITS hit counts across variants — a
      // total-score tie could hide that; an adversarial-hits tie is the honest refusal.
      // buildVariantRows is the pure variant engine (exported so the offline suite drives
      // it with synthetic held-out rows); the raw_contamination bracket keeps the proof
      // deterministic on tie-ceiling snapshots (see the header comment).
      const rows = buildVariantRows(heldOut, cfg.sensitivity_sweep, cfg);
      for (const row of rows) {
        process.stdout.write(
          'SENSITIVITY ' + row.label +
            ' | score ' + row.score.toFixed(2) +
            ' | adversarial-hits ' + row.adversarialHits + '\n'
        );
      }
      try {
        const proof = evaluateSensitivityProof(rows);
        process.stdout.write(
          'SENSITIVITY PROOF: ' + proof.variants + ' variants, ' + proof.distinct +
            ' distinct adversarial-hits values — editing the thresholds JSON moves the adversarial class across the gray band.\n'
        );
      } catch (proofErr) {
        // Hard named throw from the pure core — loud here, nonzero exit, cleanup-safe
        // (v2 created nothing, so there is nothing to leak).
        process.stdout.write('CALIBRATION ERROR (fatal): ' + String(proofErr.message || proofErr) + '\n');
        process.exitCode = 1;
        return;
      }
    }

    process.exitCode = 0;
  } catch (err) {
    // Loud actionable failure; exit 1 stays distinct from the guardrail exit 2 so a
    // branch never mistakes a connection failure for "collection too small". Nothing
    // is ever created by v2, so this path is residue-free by construction.
    const detail = String(err && err.message || String(err));
    const cause = err && err.cause ? ' | cause: ' + String((err.cause && err.cause.message) || String(err.cause)) : '';
    process.stderr.write(`[calibration] ERROR: ${detail}${cause}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  cliMain();
}

module.exports = {
  // pure cores (S04-T2's offline suite drives these with synthetic captured points)
  tokenizeContent,
  buildAutoQueries,
  applyThresholdPipeline,
  classifyBands,
  summarizeGates,
  formatGatesLine,
  evaluateSensitivityProof,
  validateThresholdConfig,
  buildVariantRows,
  toSearchVector,
  namedVectorShape,
  sortRawHits,
  countDistinctTokenOverlap,
  canonicalizePointId,
  // contract constants
  SELF_CAP,
  AUTO_QUERY_TOTAL,
  AUTO_QUERY_MIN,
  GRAY_LOW,
  GRAY_HIGH,
  REQUIRED_KEYS,
  NUMERIC_KEYS,
  DEFAULT_MIN_POINTS,
};
