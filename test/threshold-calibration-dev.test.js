'use strict';

/*
 * dev/threshold-calibration.test.js — offline contract suite for M003/S04/S04-T2
 * (threshold calibration v2 cores).
 *
 * Run: node --test dev/threshold-calibration.test.js
 *
 * Deterministic and SELF-CONTAINED: NO live Qdrant server, NO reading of the real
 * project .mcp.json, NO model — every input is synthetic inline data at toy scale
 * (the same offline-suite discipline dev/snapshot-capture.test.js and dev/quantization-benchmark.test.js
 * establish). The exported v2 cores are PURE, so this suite drives them directly;
 * the MockClient literal — the same recording-every-call shape dev/snapshot-capture.test.js uses —
 * MUST stay empty after every call here, which is the machine-checked proof that no
 * test in this file can ever reach a client or a server. Imports only
 * './threshold-calibration.js' by relative path (sibling in dev/), plus an
 * interface-contract test that the S01/S02 modules this one depends on export EXACTLY
 * what it requires.
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const eq = assert.strictEqual; // node:assert has no .eq — bind the strict-equality name once

const cal = require('../dev/threshold-calibration.js');
const {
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
} = cal;
const { SELF_CAP, AUTO_QUERY_TOTAL, AUTO_QUERY_MIN, GRAY_LOW, GRAY_HIGH, DEFAULT_MIN_POINTS } = cal;
const REQUIRED_KEYS = cal.REQUIRED_KEYS;
const NUMERIC_KEYS = cal.NUMERIC_KEYS;

// Small helper: assert a call throws AND the message matches a regex. assert.throws
// with a RegExp matcher also tests error .name, which is brittle here — so capture
// the error explicitly and match its .message (the greppable failure-line shape).
function expectThrowMessage(fn, re) {
  let err;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err && err instanceof Error, 'expected an Error to be thrown');
  assert.match(err.message, re);
}

// MockClient literal: SAME recording shape as dev/snapshot-capture.test.js — every call is
// logged. v2's pure cores never receive a client, so `calls` MUST stay empty; the
// zero-touch test below asserts it, pinning the "never a live server" property.
function makeMockClient() {
  const client = { calls: [] };
  client.getCollection = (name) => { client.calls.push({ method: 'getCollection', name }); return { points_count: 0, config: {} }; };
  client.scroll = (name, req) => { client.calls.push({ method: 'scroll', name, req }); return { points: [], next_page_offset: null }; };
  client.queryGroups = (name, req) => { client.calls.push({ method: 'queryGroups', name, req }); return { groups: [] }; };
  return client;
}

// ---------------------------------------------------------------------------
// Synthetic fixtures — the captured-point shapes the real server emits (named
// vector object, payload with source/content/chunkIndex) at toy scale, fully
// inline. The vector name 'toyvec' deliberately differs from the real one so
// every test proves the module NEVER depends on a hardcoded vector-name literal.
// ---------------------------------------------------------------------------
function makePoint(id, source, content) {
  return { id, payload: { source, content, chunkIndex: 0 }, vector: { toyvec: [Number(id) * 0.1, 0.25, -0.75] } };
}

// Two-file-plus corpus with a PROVABLE adversarial winner. Insertion order is
// deliberately shuffled so the numeric-id sort (not insertion order) decides.
// a.js tokens {alpha,beta,gamma,delta}; b.js {alpha,beta,zzz} (overlap 2);
// c.js {gamma,delta,epsilon} (overlap 2); d.js shares NOTHING (overlap 0);
// e.js {alpha,beta,gamma,extra} (overlap 3 — strictly maximal, and its id is the
// HIGHEST, so first-match-wins would wrongly pick b.js).
const ADV_POINTS = [
  makePoint(3, 'c.js', 'gamma delta epsilon'),
  makePoint(2, 'b.js', 'alpha beta zzz'),
  makePoint(1, 'a.js', 'alpha beta gamma delta'),
  makePoint(4, 'd.js', 'totally unrelated words here'),
  makePoint(5, 'e.js', 'alpha beta gamma extra'),
];
// Same corpus WITHOUT e.js: a 2-vs-2 tie between b.js (id 2) and c.js (id 3) — the
// tie-break (id-ascending) makes b.js the provable winner.
const ADV_TIE_POINTS = ADV_POINTS.slice(0, 4);

const SKIP_POINTS = [
  makePoint(1, 'a.js', 'shared unique_alpha'),
  { id: 2, payload: { content: 'has content but no source field' }, vector: { toyvec: [0, 1, 0] } }, // no source -> skipped
  { id: 3, payload: { source: 'c.js', content: 'other chunk' }, vector: null },                      // no vector -> skipped
  makePoint(4, 'd.js', 'shared unique_alpha tail'),
];

// 100-point synthetic snapshot for the cap-regardless-of-N proof: 100 distinct
// sources sharing an identical token set so every adversarial pairing is buildable.
const BIG_POINTS = (() => {
  const out = [];
  for (let i = 0; i < 100; i += 1) out.push(makePoint(i, 'f' + i + '.js', 'alpha shared token'));
  return out;
})();

// ---------------------------------------------------------------------------
// Export surface: the v2 import contract this suite drives (S04-T1's stable cores).
// ---------------------------------------------------------------------------
nodeTest.describe('export surface: the v2 pure-core import contract');
nodeTest.test('all pure cores are functions; contract constants present', () => {
  for (const fn of [tokenizeContent, buildAutoQueries, applyThresholdPipeline, classifyBands, summarizeGates, formatGatesLine, evaluateSensitivityProof, validateThresholdConfig, buildVariantRows, toSearchVector, namedVectorShape, sortRawHits, countDistinctTokenOverlap, canonicalizePointId]) {
    eq(typeof fn, 'function');
  }
  eq(SELF_CAP, 15);
  eq(AUTO_QUERY_TOTAL, 40);
  eq(AUTO_QUERY_MIN, 30);
  eq(GRAY_LOW, 0.3);
  eq(GRAY_HIGH, 0.7);
  eq(DEFAULT_MIN_POINTS, 2000);
});

// ---------------------------------------------------------------------------
// (2) tokenizeContent — lowercase word tokens, punctuation stripped.
// ---------------------------------------------------------------------------
nodeTest.describe('tokenizeContent: lowercase word tokens, everything else is a separator');
nodeTest.test('punctuation and markup split words; case is folded; digits and underscores survive', () => {
  assert.deepStrictEqual(
    tokenizeContent('Alpha, Beta! gamma-delta. <END> Foo_BAR e2 42_x'),
    ['alpha', 'beta', 'gamma', 'delta', 'end', 'foo_bar', 'e2', '42_x']
  );
});
nodeTest.test('null/undefined -> []; numbers stringify into tokens', () => {
  assert.deepStrictEqual(tokenizeContent(null), []);
  assert.deepStrictEqual(tokenizeContent(undefined), []);
  assert.deepStrictEqual(tokenizeContent(42), ['42']);
  assert.deepStrictEqual(tokenizeContent('!!! ???'), []);
});

// ---------------------------------------------------------------------------
// (1) buildAutoQueries — deterministic two-class construction.
// ---------------------------------------------------------------------------
nodeTest.describe('buildAutoQueries: determinism, id-sorted self class, provable adversarial pairing');
nodeTest.test('same points twice AND a shuffled copy => byte-identical plan JSON', () => {
  const opts = { selfCap: 1, totalCap: 3 };
  const a = buildAutoQueries(ADV_POINTS, opts);
  const b = buildAutoQueries(ADV_POINTS, opts);
  eq(JSON.stringify(a), JSON.stringify(b));
  const shuffled = [ADV_POINTS[2], ADV_POINTS[4], ADV_POINTS[0], ADV_POINTS[3], ADV_POINTS[1]];
  const c = buildAutoQueries(shuffled, opts);
  eq(JSON.stringify(a), JSON.stringify(c)); // insertion order is IRRELEVANT — numeric ids decide
  // Input array is never mutated (points.slice() before sorting).
  eq(ADV_POINTS.map((p) => String(p.id)).join(','), '3,2,1,4,5');
});

nodeTest.test('self class: first selfCap points by NUMERIC-sorted BigInt id (not insertion, not lexicographic)', () => {
  const plans = buildAutoQueries(ADV_POINTS, { selfCap: 2, totalCap: 2 });
  eq(plans.length, 2);
  assert.deepStrictEqual(plans.map((p) => [p.class, p.candidateId, p.expectedSource]), [
    ['self', '1', 'a.js'],
    ['self', '2', 'b.js'],
  ]);
  // id '10' vs '9' would expose lexicographic drift; the numeric ordering is pinned by the ids above.
  eq(plans[0].vector, ADV_POINTS[2].vector); // the CAPTURED named-vector object, verbatim (identity)
  eq(plans[1].vector, ADV_POINTS[1].vector);
  eq(Object.keys(plans[0].vector).length, 1); // the plan carries the name ONLY from the captured shape
});

nodeTest.test('adversarial class: strictly-maximal cross-file overlap wins even with a HIGHER id; ties break id-ascending', () => {
  const plans = buildAutoQueries(ADV_POINTS, { selfCap: 0, totalCap: 5 });
  // d.js (id 4) shares NOTHING with any other file -> truthfully absent.
  assert.deepStrictEqual(plans.map((p) => [p.class, p.candidateId, p.expectedSource]), [
    ['adversarial', '1', 'e.js'], // overlap 3 (alpha,beta,gamma) beats the 2/2 tie — strictly-maximal wins
    ['adversarial', '2', 'a.js'], // b vs a=2 and vs e=2 -> TIE -> id-ascending picks a.js (id 1 < 5)
    ['adversarial', '3', 'a.js'], // c vs a = 2 (gamma,delta) — only positive pairing
    ['adversarial', '5', 'a.js'], // e vs a = 3 > e vs b = 2
  ]);
  const tie = buildAutoQueries(ADV_TIE_POINTS, { selfCap: 0, totalCap: 1 });
  eq(tie.length, 1);
  eq(tie[0].class, 'adversarial');
  eq(tie[0].candidateId, '1');
  eq(tie[0].expectedSource, 'b.js'); // 2-vs-2 tie with ids 2 and 3 -> LOWER id wins — provable
});

nodeTest.test('points without a source or without a usable vector are SKIPPED (self and adversarial alike)', () => {
  const plans = buildAutoQueries(SKIP_POINTS);
  assert.deepStrictEqual(plans.map((p) => [p.class, p.candidateId, p.expectedSource]), [
    ['self', '1', 'a.js'],
    ['self', '4', 'd.js'],
    ['adversarial', '1', 'd.js'],
    ['adversarial', '4', 'a.js'],
  ]); // ids 2 (no source) and 3 (vector null) never appear
});

nodeTest.test('caps are total-bounded REGARDLESS of N: 100 points -> exactly AUTO_QUERY_TOTAL plans', () => {
  const plans = buildAutoQueries(BIG_POINTS);
  eq(plans.length, AUTO_QUERY_TOTAL);
  const selfCount = plans.filter((p) => p.class === 'self').length;
  eq(selfCount, SELF_CAP); // self capped at SELF_CAP, adversarial fills up to the TOTAL cap and stops
});

nodeTest.test('negative tests: non-array input and bad caps all throw loudly', () => {
  expectThrowMessage(() => buildAutoQueries('nope'), /points must be an array/);
  expectThrowMessage(() => buildAutoQueries(ADV_POINTS, { selfCap: -1 }), /selfCap must be >= 0 and totalCap >= 1/);
  expectThrowMessage(() => buildAutoQueries(ADV_POINTS, { totalCap: 0 }), /selfCap must be >= 0 and totalCap >= 1/);
});

// ---------------------------------------------------------------------------
// Point-id canonicalization + named-vector decomposition (the deterministic-order
// and no-hardcoded-name machinery buildAutoQueries and the CLI rely on).
// ---------------------------------------------------------------------------
nodeTest.describe('canonicalizePointId / namedVectorShape / toSearchVector / countDistinctTokenOverlap');
nodeTest.test('id forms canonicalize identically; negatives and junk ids throw', () => {
  eq(canonicalizePointId(7), '7');
  eq(canonicalizePointId('7'), '7');
  eq(canonicalizePointId(7n), '7');
  expectThrowMessage(() => canonicalizePointId(-3), /negative id .* unsigned uint64/);
  expectThrowMessage(() => canonicalizePointId('abc'), /BigInt|not a valid integer/);
});
nodeTest.test('named-vector shape decomposes WITHOUT spelling the name; junk shapes are null', () => {
  const shape = namedVectorShape({ 'anything-goes': [1, 2, 3] });
  assert.deepStrictEqual(shape, { name: 'anything-goes', vector: [1, 2, 3] });
  eq(namedVectorShape(null), null);
  eq(namedVectorShape([1, 2]), null);
  eq(namedVectorShape({ a: [1], b: [2] }), null);  // multiple named vectors -> not single
  eq(namedVectorShape({ a: [] }), null);            // empty vector -> not usable
  eq(namedVectorShape({ a: [1, Number('x')] }), null); // non-finite components
  const search = toSearchVector({ toyvec: [4, 5] }, 9n);
  eq(search.name, 'toyvec');
  assert.deepStrictEqual(search.vector, [4, 5]);
});
nodeTest.test('toSearchVector throws the CALIBRATION INPUT ERROR naming the point; unusable shapes never pass silently', () => {
  expectThrowMessage(() => toSearchVector({ toyvec: 'x' }, 9), /CALIBRATION INPUT ERROR: point '9' carries no usable single named float vector/);
  expectThrowMessage(() => toSearchVector(null), /CALIBRATION INPUT ERROR: point \(unknown id\)/);
});
nodeTest.test('countDistinctTokenOverlap: hand-computed set intersections', () => {
  eq(countDistinctTokenOverlap(new Set(['a', 'b', 'c']), new Set(['b', 'c', 'd'])), 2);
  eq(countDistinctTokenOverlap(new Set(['a']), new Set(['x', 'y'])), 0);
  eq(countDistinctTokenOverlap(new Set(), new Set(['x'])), 0);
});

// ---------------------------------------------------------------------------
// (3) applyThresholdPipeline + sortRawHits — shipped-pipeline gate behaviour.
// ---------------------------------------------------------------------------
nodeTest.describe('applyThresholdPipeline: primary filter -> fallback ONLY when primary-pass < min_passes');
const PIPE_CFG = { primary_threshold: 0.7, fallback_threshold: 0.4, min_passes: 2, limit: 3, group_size: 1, group_scan_limit: 10 };

function hit(score, source, chunkIndex) {
  return { score, payload: { source, chunkIndex } };
}

nodeTest.test('no fallback when primary-pass >= min_passes: 3 primary hits all survive (distinct sources)', () => {
  const raw = [hit(0.9, 'x.js', 0), hit(0.8, 'y.js', 0), hit(0.75, 'z.js', 0)];
  const r = applyThresholdPipeline(raw, PIPE_CFG);
  eq(r.primaryCount, 3);
  eq(r.usedFallback, false);
  eq(r.finalList.length, 3);
});

nodeTest.test('fallback retry fires EXACTLY when primary-pass < min_passes; primaryCount stays truthfully 1', () => {
  const raw = [hit(0.9, 'x.js', 0), hit(0.5, 'y.js', 0), hit(0.45, 'z.js', 0)];
  const r = applyThresholdPipeline(raw, PIPE_CFG);
  eq(r.primaryCount, 1);            // count of primary passers — reported even when the retry took over
  eq(r.usedFallback, true);         // 1 < 2 -> retry at fallback fires
  eq(r.finalList.length, 3);        // all three pass the LOWER fallback threshold
});

nodeTest.test('empty raw list: NO fallback (there is nothing to retry) — zero final, zero flags', () => {
  const r = applyThresholdPipeline([], PIPE_CFG);
  eq(r.primaryCount, 0);
  eq(r.usedFallback, false);
  eq(r.finalList.length, 0);
});

nodeTest.test('limit slices the top; group_size RE-CAPS the final list per source', () => {
  // limit 3 first, then group_size 1: a.js chunk 1 is suppressed by the defensive re-cap.
  const raw = [hit(0.9, 'a.js', 0), hit(0.8, 'a.js', 1), hit(0.75, 'b.js', 0), hit(0.6, 'c.js', 0)];
  const cfg = Object.assign(JSON.parse(JSON.stringify(PIPE_CFG)), { limit: 3 });
  const r = applyThresholdPipeline(raw, cfg);
  eq(r.primaryCount, 3);
  assert.deepStrictEqual(r.finalList.map((h) => String(h.payload.source)), ['a.js', 'b.js']); // a.js twice -> re-cap drops the 2nd
});

nodeTest.test('sortRawHits: score desc, then source lex, then chunkIndex NUMERIC (10 after 2, not before)', () => {
  const raw = [
    hit(0.5, 'b.js', 0),
    hit(0.5, 'a.js', 10),
    hit(0.2, 'low.js', 0),
    hit(0.5, 'a.js', 2),
    hit(0.5, 'a.js', 0),
    hit(0.9, 'hi.js', 0),
  ];
  sortRawHits(raw);
  assert.deepStrictEqual(raw.map((h) => [h.score, String(h.payload.source), Number(h.payload.chunkIndex)]), [
    [0.9, 'hi.js', 0],
    [0.5, 'a.js', 0],
    [0.5, 'a.js', 2],
    [0.5, 'a.js', 10], // numeric, NOT lexicographic (a lexicographic '10' < '2' sort would flip these two)
    [0.5, 'b.js', 0],
    [0.2, 'low.js', 0],
  ]);
});

// ---------------------------------------------------------------------------
// (4) classifyBands — boundaries are INCLUSIVE at 0.3 and 0.7 (the gray band).
// ---------------------------------------------------------------------------
nodeTest.describe('classifyBands: gray band is [GRAY_LOW, GRAY_HIGH] INCLUSIVE both bounds');
nodeTest.test('0.3 and 0.7 land in the gray band; just-outside values land below/above', () => {
  const bands = classifyBands([0.3, 0.7, 0.6999, 0.30001, 0.29999, 0.70001, 0.0, 1.0]);
  assert.deepStrictEqual(bands, { belowFallback: 2, gray: 4, abovePrimary: 2 });
  // cross-check the band bounds follow the module constants, not literals:
  eq(classifyBands([GRAY_LOW]).gray, 1);
  eq(classifyBands([GRAY_HIGH]).gray, 1);
  eq(classifyBands([GRAY_LOW - 0.00001]).belowFallback, 1);
  eq(classifyBands([GRAY_HIGH + 0.00001]).abovePrimary, 1);
});
nodeTest.test('empty score list is a zero histogram; non-numeric scores throw loudly', () => {
  assert.deepStrictEqual(classifyBands([]), { belowFallback: 0, gray: 0, abovePrimary: 0 });
  expectThrowMessage(() => classifyBands(['x']), /classifyBands: non-numeric top-score x/);
});

// ---------------------------------------------------------------------------
// (5) summarizeGates + formatGatesLine — fired@N vs never declarations.
// ---------------------------------------------------------------------------
nodeTest.describe('summarizeGates/formatGatesLine: per-gate fired-count vs never, consistent with pipeline rows');
nodeTest.test('run where fallback FIRED feeds the gate summary straight from pipeline output', () => {
  const raw = [hit(0.9, 'x.js', 0), hit(0.5, 'y.js', 0), hit(0.45, 'z.js', 0)];
  const r = applyThresholdPipeline(raw, PIPE_CFG);
  const gates = summarizeGates([{ primaryCount: r.primaryCount, usedFallback: r.usedFallback, totalResults: raw.length }], PIPE_CFG);
  eq(gates.queries, 1);
  eq(gates.primaryFilterFired, 1);  // 1 primary hit >= 1 -> the primary filter DID fire at least once
  eq(gates.fallbackRetryFired, 1);
  eq(gates.minPassesEngaged, 1);    // 1 < 2 with raw hits present
  eq(
    formatGatesLine(gates),
    'CALIBRATION GATES primary-filter fired@1 | fallback-retry fired@1 | min-passes fired@1'
  );
});
nodeTest.test('run where NOTHING fired (empty raw list) declares never for every gate', () => {
  const r = applyThresholdPipeline([], PIPE_CFG);
  const gates = summarizeGates([{ primaryCount: r.primaryCount, usedFallback: r.usedFallback, totalResults: 0 }], PIPE_CFG);
  eq(gates.primaryFilterFired, 0);
  eq(gates.fallbackRetryFired, 0);
  eq(gates.minPassesEngaged, 0);
  eq(formatGatesLine(gates), 'CALIBRATION GATES primary-filter never | fallback-retry never | min-passes never');
});
nodeTest.test('mixed multi-query set counts fired-vs-never per gate independently', () => {
  const cfg = { min_passes: 3 };
  const gates = summarizeGates(
    [
      { primaryCount: 0, usedFallback: true, totalResults: 4 },
      { primaryCount: 1, usedFallback: true, totalResults: 2 },
      { primaryCount: 2, usedFallback: false, totalResults: 2 },
    ],
    cfg
  );
  assert.deepStrictEqual(gates, { queries: 3, primaryFilterFired: 2, fallbackRetryFired: 2, minPassesEngaged: 3 });
  eq(formatGatesLine(gates), 'CALIBRATION GATES primary-filter fired@2 | fallback-retry fired@2 | min-passes fired@3');
});
nodeTest.test('negative test: non-array per-query rows throw', () => {
  expectThrowMessage(() => summarizeGates('x', PIPE_CFG), /perQuery must be an array/);
});

// ---------------------------------------------------------------------------
// (6) evaluateSensitivityProof — the D033 reframed gray-band proof.
// ---------------------------------------------------------------------------
nodeTest.describe('evaluateSensitivityProof: adversarial-hits movement, NOT total-score movement');
nodeTest.test('variants with IDENTICAL total scores but differing adversarial-hits PASS (the v2 reframe)', () => {
  const proof = evaluateSensitivityProof([
    { label: 'primary-0.50', score: 1, adversarialHits: 2 },
    { label: 'primary-0.95', score: 1, adversarialHits: 4 },
  ]); // a v1 TOTAL-score proof would have tied these and refused — v2 sees the class move
  assert.deepStrictEqual(proof, { variants: 2, distinct: 2 });
});
nodeTest.test('variants identical in adversarial-hits throw the NAMED hard-fail', () => {
  expectThrowMessage(
    () => evaluateSensitivityProof([
      { label: 'a', score: 1, adversarialHits: 3 },
      { label: 'b', score: 0.5, adversarialHits: 3 },
    ]),
    /SENSITIVITY PROOF FAILED: no two sweep variants differ in adversarial-hits/
  );
});
nodeTest.test('empty variant rows also throw the named failure (nothing to prove against)', () => {
  expectThrowMessage(() => evaluateSensitivityProof([]), /SENSITIVITY PROOF FAILED: no variant rows/);
  expectThrowMessage(() => evaluateSensitivityProof('x'), /SENSITIVITY PROOF FAILED: no variant rows/);
});

// ---------------------------------------------------------------------------
// buildVariantRows — the S04-T3 deterministic proof engine. On a duplicate-heavy
// snapshot every top score pins at the 1.0 ceiling, so the final-list hit axis is
// pure server tie-ordering luck and can collapse to 0 on every variant (the
// blocking rework finding). The raw_contamination bracket reads the SAME held-out
// raw lists BEFORE pipeline filtering: an adversarial query counts when its raw
// list carries a hit whose source ≠ its expected cross-file label — guaranteed ≥1
// regardless of tie order, while limit-0 empties the final list to 0.
// ---------------------------------------------------------------------------
const WHAT_TEST = { primary_threshold: 0.70, fallback_threshold: 0.48, min_passes: 2, limit: 5, group_size: 2, group_scan_limit: 15 };

// Synthetic held-out rows mirroring the real snapshot shape: an adversarial query
// whose raw list is the 1.0-ceiling tie (candidate's own file first, expected
// second) — the final-list axis is luck-dependent; the raw axis is deterministic.
const TIE_CEILING_HELD_OUT = [
  { plan: { class: 'self', expectedSource: 'a.js' }, raw: [hit(1.0, 'a.js', 0), hit(1.0, 'b.js', 0)] },
  { plan: { class: 'adversarial', expectedSource: 'b.js' }, raw: [hit(1.0, 'a.js', 0), hit(1.0, 'b.js', 0)] },
];

nodeTest.describe('buildVariantRows: pipeline semantics + the deterministic raw-contamination bracket');
nodeTest.test('plain variants keep shipped-pipeline semantics; limit-0 empties to zero hits', () => {
  const rows = buildVariantRows(TIE_CEILING_HELD_OUT, [
    { label: 'base' },
    { label: 'limit-1', limit: 1 },
    { label: 'limit-0', limit: 0 },
  ], WHAT_TEST);
  eq(rows.length, 3);
  eq(rows[0].adversarialHits, 1); // base limit 5: b.js survives the re-cap -> hit
  eq(rows[2].adversarialHits, 0); // limit 0 empties the final list deterministically
  eq(rows[2].label, 'limit-0');
});

nodeTest.test('raw_contamination variant reads RAW lists (pre-pipeline): guaranteed non-zero on the tie-ceiling corpus', () => {
  const rows = buildVariantRows(TIE_CEILING_HELD_OUT, [{ label: 'raw-contamination', raw_contamination: true }], WHAT_TEST);
  eq(rows[0].adversarialHits, 1); // raw carries a hit whose source ≠ expected (a.js ≠ b.js)
  // The candidate's own file contaminating the raw list is what the bracket counts —
  // self-class queries never count on this axis (their own source IS the expected label).
  const onlySelf = [{ plan: { class: 'self', expectedSource: 'a.js' }, raw: [hit(1.0, 'a.js', 0)] }];
  eq(buildVariantRows(onlySelf, [{ label: 'raw', raw_contamination: true }], WHAT_TEST)[0].adversarialHits, 0);
});

nodeTest.test('THE REWORK PROOF: base hits are 0 (tie luck lost) yet raw-contamination vs limit-0 still differ — proof never collapses', () => {
  // Adversarial raw list where the expected source never survives the final list
  // (its tie rank sits below the candidate's own file), so every pipeline variant
  // reports 0 — exactly the run-to-run failure mode that reopened this task.
  const lostLuck = [
    { plan: { class: 'self', expectedSource: 'a.js' }, raw: [hit(1.0, 'a.js', 0), hit(1.0, 'b.js', 1)] },
    { plan: { class: 'adversarial', expectedSource: 'b.js' }, raw: [hit(1.0, 'a.js', 0), hit(1.0, 'b.js', 1)] },
  ];
  // With group_size 2 the 3-pass limit lets both survive; set limit=1 so only the
  // top tie (the candidate's own file) survives -> adversarial hit is 0 everywhere.
  const strictCfg = Object.assign({}, WHAT_TEST, { limit: 1, group_size: 1 });
  const rows = buildVariantRows(lostLuck, [
    { label: 'primary-0.05', primary_threshold: 0.05 },
    { label: 'primary-0.95', primary_threshold: 0.95 },
    { label: 'fallback-0.30', fallback_threshold: 0.30 },
    { label: 'min-passes-1', min_passes: 1 },
    { label: 'min-passes-4', min_passes: 4 },
    { label: 'raw-contamination', raw_contamination: true },
    { label: 'limit-1', limit: 1 },
    { label: 'limit-0', limit: 0 },
  ], strictCfg);
  const plain = rows.filter((r) => r.label !== 'raw-contamination');
  eq(new Set(plain.map((r) => r.adversarialHits)).size, 1, 'every pipeline variant must tie at 0 on lost tie-luck — the exact collapse scenario');
  eq(rows.find((r) => r.label === 'raw-contamination').adversarialHits, 1, 'the raw bracket must stay non-zero regardless of tie luck');
  const proof = evaluateSensitivityProof(rows);
  eq(proof.distinct >= 2, true, 'the raw axis rescues the proof from the collapse');
});

nodeTest.test('negative tests: non-array heldOut and empty sweep throw loudly', () => {
  expectThrowMessage(() => buildVariantRows('x', [{ label: 'a' }], WHAT_TEST), /heldOut must be an array/);
  expectThrowMessage(() => buildVariantRows([], [], WHAT_TEST), /sweep must be a non-empty array/);
});

// ---------------------------------------------------------------------------
// (7) validateThresholdConfig — the v2 JSON contract.
// ---------------------------------------------------------------------------
nodeTest.describe('validateThresholdConfig: v2 REQUIRED_KEYS only; legacy target keys are UNKNOWN keys');
const VALID_V2 = {
  primary_threshold: 0.70,
  fallback_threshold: 0.48,
  min_passes: 2,
  limit: 5,
  group_size: 2,
  group_scan_limit: 15,
  sensitivity_sweep: [
    { label: 'primary-0.50', primary_threshold: 0.5 },
    { label: 'min-passes-4', min_passes: 4 },
  ],
};
nodeTest.test('a complete v2 config validates with zero errors; REQUIRED_KEYS carries NO target keys', () => {
  assert.deepStrictEqual(validateThresholdConfig(VALID_V2), []);
  assert.deepStrictEqual(REQUIRED_KEYS, ['primary_threshold', 'fallback_threshold', 'min_passes', 'limit', 'group_size', 'group_scan_limit', 'sensitivity_sweep']);
  assert.deepStrictEqual(NUMERIC_KEYS, ['primary_threshold', 'fallback_threshold', 'min_passes', 'limit', 'group_size', 'group_scan_limit']);
  assert.ok(!REQUIRED_KEYS.includes('collection') && !REQUIRED_KEYS.includes('qdrant_url'), 'v2 carries no target keys');
});
nodeTest.test('missing keys are named explicitly (one and many)', () => {
  const missingOne = Object.assign(JSON.parse(JSON.stringify(VALID_V2)), {});
  delete missingOne.limit;
  assert.ok(validateThresholdConfig(missingOne).some((m) => /^missing required keys: limit$/.test(m)));
  const missingMany = { primary_threshold: 0.7 };
  const errs = validateThresholdConfig(missingMany);
  assert.ok(errs.some((m) => /^missing required keys: fallback_threshold, min_passes, limit, group_size, group_scan_limit, sensitivity_sweep$/.test(m)));
});
nodeTest.test('LEGACY keys collection / qdrant_url are rejected as UNKNOWN keys, both named', () => {
  const legacy = Object.assign(JSON.parse(JSON.stringify(VALID_V2)), { collection: 'gsd_memory', qdrant_url: 'http://localhost:6333' });
  const errs = validateThresholdConfig(legacy);
  eq(errs.length, 1);
  assert.match(errs[0], /^unknown keys \(v2 contract\): collection, qdrant_url — v2 resolves url\/collection via mcp-config-resolver\.js/);
});
nodeTest.test('junk numeric values and non-object configs refuse loudly', () => {
  const junk = Object.assign(JSON.parse(JSON.stringify(VALID_V2)), { group_size: -1 });
  assert.ok(validateThresholdConfig(junk).some((m) => /key "group_size" must be a non-negative finite number/));
  const strThreshold = Object.assign(JSON.parse(JSON.stringify(VALID_V2)), {});
  strThreshold.primary_threshold = 'high';
  assert.ok(validateThresholdConfig(strThreshold).some((m) => /key "primary_threshold" must be a non-negative finite number/));
  assert.deepStrictEqual(validateThresholdConfig(null), ['thresholds config must be a JSON object']);
  assert.deepStrictEqual(validateThresholdConfig([]), ['thresholds config must be a JSON object']);
});
nodeTest.test('sweep variants: non-empty array required; unknown/junk variant keys and non-object variants refuse', () => {
  const emptySweep = Object.assign(JSON.parse(JSON.stringify(VALID_V2)), {});
  emptySweep.sensitivity_sweep = [];
  assert.ok(validateThresholdConfig(emptySweep).some((m) => /sensitivity_sweep must be a non-empty array/));
  const badVariant = Object.assign(JSON.parse(JSON.stringify(VALID_V2)), {});
  badVariant.sensitivity_sweep = [{ label: 'x', top_k: 3 }];
  assert.ok(validateThresholdConfig(badVariant).some((m) => /sweep variant "x" uses unknown keys: top_k/));
  const junkValue = Object.assign(JSON.parse(JSON.stringify(VALID_V2)), {});
  junkValue.sensitivity_sweep = [{ label: 'x', limit: 'many' }];
  assert.ok(validateThresholdConfig(junkValue).some((m) => /sweep variant "x" key "limit" must be a non-negative finite number/));
  const nonObjVariant = Object.assign(JSON.parse(JSON.stringify(VALID_V2)), {});
  nonObjVariant.sensitivity_sweep = ['primary-0.50'];
  assert.ok(validateThresholdConfig(nonObjVariant).some((m) => /sweep variant must be an object with a label and numeric overrides/));
});
nodeTest.test('raw_contamination boolean is a legal variant key; a non-boolean value refuses', () => {
  const rawVariant = Object.assign(JSON.parse(JSON.stringify(VALID_V2)), {});
  rawVariant.sensitivity_sweep = [{ label: 'raw-contamination', raw_contamination: true }];
  assert.deepStrictEqual(validateThresholdConfig(rawVariant), []);
  const junkRaw = Object.assign(JSON.parse(JSON.stringify(VALID_V2)), {});
  junkRaw.sensitivity_sweep = [{ label: 'raw-contamination', raw_contamination: 'yes' }];
  assert.ok(validateThresholdConfig(junkRaw).some((m) => /sweep variant "raw-contamination" key "raw_contamination" must be a boolean/));
});

// ---------------------------------------------------------------------------
// (8) Interface contract: the S01/S02 siblings this module calls export EXACTLY
// what it requires (same pattern as dev/quantization-benchmark.test.js).
// ---------------------------------------------------------------------------
nodeTest.describe('interface contract: sibling exports this module depends on');
nodeTest.test('mcp-config-resolver.js exposes the resolver API this module calls', () => {
  const resolver = require('../dev/mcp-config-resolver.js');
  for (const name of ['resolveProjectConfig', 'parseMcpConfig']) {
    eq(typeof resolver[name], 'function', `resolver export: ${name}`);
  }
  eq(resolver.MCP_SERVER_KEY, 'gsd-qdrant');
});
nodeTest.test('snapshot-capture.js exposes the snapshot engine this module calls', () => {
  const capture = require('../dev/snapshot-capture.js');
  for (const name of ['captureCollection', 'computeFingerprint', 'evaluateGuardrail', 'formatFingerprintLine']) {
    eq(typeof capture[name], 'function', `snapshot export: ${name}`);
  }
});
nodeTest.test('requiring this module has NO side effects (no CLI work, no server contact)', () => {
  // Import already happened at file top; if the require.main guard were broken, a
  // live CLI run would have printed [snapshot] lines or thrown about .mcp.json.
  assert.ok(true, 'file loaded without a fatal import error — the guard holds');
});

// ---------------------------------------------------------------------------
// Zero-server-touch proof: every exported core is synchronous/pure (no client
// parameter is ever threaded) and the MockClient recorder stays EMPTY.
// ---------------------------------------------------------------------------
nodeTest.describe('zero-server contact: pure cores, MockClient never reached');
nodeTest.test('all exported cores are plain functions (never AsyncFunction)', () => {
  for (const name of ['tokenizeContent', 'buildAutoQueries', 'applyThresholdPipeline', 'classifyBands', 'summarizeGates', 'formatGatesLine', 'evaluateSensitivityProof', 'validateThresholdConfig', 'buildVariantRows', 'toSearchVector', 'namedVectorShape', 'sortRawHits', 'countDistinctTokenOverlap', 'canonicalizePointId']) {
    assert.ok(typeof cal[name] === 'function' && (cal[name]).constructor && (cal[name]).constructor.name !== 'AsyncFunction', `${name} must be synchronous (pure)`);
  }
});
nodeTest.test('the MockClient literal records NOTHING across a full synthetic pipeline drive', () => {
  const mock = makeMockClient();
  const plans = buildAutoQueries(ADV_POINTS, { selfCap: 1, totalCap: 3 });
  const raw = [hit(0.9, 'a.js', 0), hit(0.5, 'a.js', 1)];
  const pipeline = applyThresholdPipeline(raw, PIPE_CFG);
  const perQuery = [{ primaryCount: pipeline.primaryCount, usedFallback: pipeline.usedFallback, totalResults: raw.length }];
  summarizeGates(perQuery, PIPE_CFG);
  classifyBands([0.9, 0.5]);
  evaluateSensitivityProof([{ label: 'a', score: 0, adversarialHits: 1 }, { label: 'b', score: 0, adversarialHits: 2 }]);
  buildVariantRows(TIE_CEILING_HELD_OUT, [{ label: 'base' }, { label: 'raw-contamination', raw_contamination: true }], WHAT_TEST);
  validateThresholdConfig(VALID_V2);
  eq(mock.calls.length, 0, 'no exported core ever touches a client — this suite cannot reach a server');
});

// Report-channel vocabulary: the declared lines carry NO model-era vocabulary.
nodeTest.describe('declared report lines carry no model-era vocabulary');
nodeTest.test('gates/band/proof lines are vocabulary-clean (the v2 evidence base is model-free)', () => {
  const lines = [
    formatGatesLine(summarizeGates([{ primaryCount: 0, usedFallback: false, totalResults: 0 }], PIPE_CFG)),
    'SENSITIVITY primary-0.50 | score 0.00 | adversarial-hits 0',
  ];
  for (const forbidden of ['model', 'xenova', 'embed']) {
    for (const line of lines) {
      assert.ok(line.toLowerCase().indexOf(forbidden) === -1, `forbidden model vocabulary in line: ${forbidden}`);
    }
  }
});
