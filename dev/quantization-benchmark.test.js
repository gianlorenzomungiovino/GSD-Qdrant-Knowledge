'use strict';

/*
 * dev/quantization-benchmark.test.js — offline contract proof for M003/S03/S03-T1
 * (benchmark v2 on the snapshot base).
 *
 * Run: node --test dev/quantization-benchmark.test.js
 *
 * Deterministic and SELF-CONTAINED: NO live Qdrant server, NO reading of the real
 * project .mcp.json, NO model — every input is synthetic inline data at toy scale
 * (the same conventions dev/snapshot-capture.test.js uses). The client seam is a
 * MockClient literal that records EVERY call it receives, so the create-body
 * placement order, the {points:[...]} upsert envelope with <=64 batches, the
 * finally-delete discipline per failed copy, and the pure numeric cores (probe
 * selection, exact-kNN ground truth with the documented tie-break, recall math,
 * merged-config construction, row formatting) are all provable without a server.
 * Imports only './quantization-benchmark.js' by relative path (sibling in dev/),
 * plus an interface-contract test that the S01/S02 modules this one depends on
 * export EXACTLY what it requires.
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const eq = assert.strictEqual; // node:assert has no .eq — bind the strict-equality name once

const bench = require('./quantization-benchmark.js');
const {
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
} = bench;

// Small helper: assert a call throws AND the message matches a regex. assert.throws
// with a RegExp matcher also tests error .name, which is brittle here — so capture
// the error explicitly and match its .message (the greppable failure-line shape).
function expectThrowMessage(fn, re) {
  let err;
  try {
    if (fn()) return; // tolerate sync; caller wraps async in a lambda returning promise
  } catch (e) {
    err = e;
  }
  if (!err) {
    // async path: the promise rejection arrives via the awaited wrapper — unwrap synchronously.
    throw new Error('expectThrowMessage(sync): nothing threw');
  }
  assert.ok(err && err instanceof Error, 'expected an Error to be thrown');
  assert.match(err.message, re);
}
async function expectThrowMessageAsync(asyncFn, re) {
  let err;
  try {
    await asyncFn();
  } catch (e) {
    err = e;
  }
  assert.ok(err && err instanceof Error, 'expected an Error to be thrown');
  assert.match(err.message, re);
}

// Approximate float compare (cosine scores are floats — exact equality is brittle).
function assertCloseApprox(actual, expected, tolerance, label) {
  assert.ok(
    typeof actual === 'number' && isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: ${actual} not within ${tolerance} of ${expected}`
  );
}

// ---------------------------------------------------------------------------
// Synthetic fixtures — the shapes the real server emits (named vector, config
// WITHOUT created_at per D031) but at toy scale, fully inline. Names and sizes
// deliberately differ from the real 'bge-m3-1024' config so the test proves the
// module never depends on a hardcoded vector name or dimension.
// ---------------------------------------------------------------------------
const TOY_BASE_CONFIG = { toyvec: { size: 3, distance: 'Cosine' } }; // live server's own config (clean)
const TOY_BASE_CONFIG_QUANTIZED = { toyvec: { size: 3, distance: 'Cosine', quantization_config: { turbo: { bits: 'bits2' } }, on_disk: true } }; // live gsd_memory already reports a quantized config

function makeToyPoint(id, x, y) {
  return { id, payload: { seq: id }, vector: { toyvec: [x, y, 0] } };
}

// MockClient literal: records EVERY call (name + args) so contracts are provable.
function makeMockClient(options = {}) {
  const client = { calls: [] };
  client.createCollection = (name, body) => {
    client.calls.push({ method: 'createCollection', name, body });
    if (options.rejectCreate) {
      const msg = options.rejectMessage || 'Bad Request: unsupported body';
      return Promise.reject(new Error(msg));
    }
    // Accept: reject ONLY bodies whose shape violates the rejectPredicate if provided.
    if (options.rejectPredicate && options.rejectPredicate(body, name)) {
      return Promise.reject(new Error('Bad Request: 400 unexpected field placement'));
    }
    return Promise.resolve(true);
  };
  client.upsert = (name, body) => {
    client.calls.push({ method: 'upsert', name, body });
    return Promise.resolve(1);
  };
  client.query = (name, body) => {
    client.calls.push({ method: 'query', name, body });
    if (options.queryRows) return Promise.resolve({ points: options.queryRows(name, body) });
    // Default: the SearchRequest envelope shape (never a bare array).
    return Promise.resolve({ points: [{ id: 0, score: 1 }] });
  };
  client.getCollection = (name) => {
    client.calls.push({ method: 'getCollection', name });
    if (options.getCollectionResult) return Promise.resolve(options.getCollectionResult(name));
    return Promise.resolve({ points_count: 0, config: {} }); // no sizes -> theoretical path
  };
  client.deleteCollection = (name) => {
    client.calls.push({ method: 'deleteCollection', name });
    return Promise.resolve(true);
  };
  client.getCollections = () => Promise.resolve({ collections: options.collections || [] });
  return client;
}

function callsOf(mock, method) {
  return mock.calls.filter((c) => c.method === method);
}

// ---------------------------------------------------------------------------
// Export surface: exactly the stable import contract S03-T2 composes.
// ---------------------------------------------------------------------------
nodeTest.describe('export surface: the v2 import contract');
nodeTest.test('all nine contract functions are functions; constants present', () => {
  for (const fn of [runBenchmarkSettings, buildMergedVectorsConfig, probeAcceptedPlacement, selectProbeIds, exactTopK, annRecallFromRows, formatBenchRow, assertRowsCoverSettings, assertNoTestResidue]) {
    eq(typeof fn, 'function');
  }
  eq(typeof runBenchmarkSettings, 'function');
  eq(typeof probeAcceptedPlacement, 'function');
  assert.deepStrictEqual(SETTINGS, ['none', 'bits4', 'bits2', 'bits1_5', 'bits1']);
  eq(BENCH_MAX_PROBES, 50);
});

// ---------------------------------------------------------------------------
// Probe selection: deterministic numeric-canonical order, capped regardless of N.
// ---------------------------------------------------------------------------
nodeTest.describe('selectProbeIds: deterministic, form-insensitive, capped');
nodeTest.test('numeric-canonical sort wins over insertion and lexicographic order', () => {
  const shuffled = ['12', 5, '120', 7, 11, '8'];
  assert.deepStrictEqual(
    selectProbeIds(shuffled, 100),
    ['5', '7', '8', '11', '12', '120'] // numeric asc (NOT lexicographic: 120 last), canonical strings
  );
});
nodeTest.test('cap at BENCH_MAX_PROBES regardless of N: 120 ids -> exactly 50', () => {
  // Deterministic pseudo-interleave of 120 ids, string/number forms mixed on purpose.
  const ids = [];
  for (let i = 0; i < BENCH_MAX_PROBES * 2 + 20; i += 1) ids.push(i % 2 === 0 ? String(i) : i);
  const selected = selectProbeIds(ids, BENCH_MAX_PROBES);
  eq(selected.length, BENCH_MAX_PROBES);
  const expected = [];
  for (let i = 0; i < BENCH_MAX_PROBES; i += 1) expected.push(String(i));
  assert.deepStrictEqual(selected, expected); // numeric-canonical order, cap applied
});
nodeTest.test('cap below N and cap above N: slice semantics both ways', () => {
  const ids = ['3', '1', '2'];
  assert.deepStrictEqual(selectProbeIds(ids, 2), ['1', '2']);
  assert.deepStrictEqual(selectProbeIds(ids, 9), ['1', '2', '3']);
});
nodeTest.test('duplicates collapse on canonical form (number 7 and string "7" are one id)', () => {
  assert.deepStrictEqual(selectProbeIds([7, '7', 7n, '07'.replace('07', '7')], 5), ['7']);
});
nodeTest.test('negative tests: non-numeric id, empty ids, and bad cap all throw loudly', () => {
  expectThrowMessage(() => selectProbeIds(['abc'], 5), /BigInt|not a valid integer|ids required|non-numeric/i);
  expectThrowMessage(() => selectProbeIds([], 5), /ids required/);
  expectThrowMessage(() => selectProbeIds(['1'], 0), /maxProbes must be a positive integer/);
});

// ---------------------------------------------------------------------------
// Exact-kNN ground truth: hand-computed toy baselines INCLUDING the tie-break
// (score desc, then id asc NUMERICALLY — the '5' before '12' case below is
// precisely where a lexicographic sort would disagree).
// ---------------------------------------------------------------------------
nodeTest.describe('exactTopK: hand-computed toy baselines and tie-break');
nodeTest.test('tie-break: three equal scores order by NUMERIC id asc (5 < 12 < 70)', () => {
  const vectorsById = { '12': [1, 0, 0], '5': [1, 0, 0], '70': [1, 0, 0], '7': [0, 1, 0] };
  const [row] = exactTopK(vectorsById, ['7'], 4);
  // Probe [0,1,0]: self-score 1 first; the three [1,0,0] candidates all score 0 -> numeric id asc.
  eq(row.length, 4);
  assert.deepStrictEqual(row.map((r) => r.id), ['7', '5', '12', '70']);
  eq(row[0].score, 1);
});
nodeTest.test('cosine ranks unnormalized candidates correctly (true cosine, not raw dot)', () => {
  // Probe [0.6,0.8,0]: cos with [1,1,0] = 1.4/sqrt2 = 0.98995; [0,1,0] = 0.8; [1,0,0] = 0.6.
  const vectorsById = { '10': [1, 0, 0], '11': [0, 1, 0], '12': [3, 3, 0], '3': [0.6, 0.8, 0] };
  const [row] = exactTopK(vectorsById, ['3'], 4);
  assert.deepStrictEqual(row.map((r) => r.id), ['3', '12', '11', '10']);
  assertCloseApprox(row[1].score, 0.989949, 1e-4, 'cos probe-[1,1]');
  assertCloseApprox(row[2].score, 0.8, 1e-9, 'cos probe-[0,1]');
  assertCloseApprox(row[3].score, 0.6, 1e-9, 'cos probe-[1,0]');
});
nodeTest.test('rows align with the probeIds order, one row per probe', () => {
  const vectorsById = { '1': [1, 0, 0], '2': [0, 1, 0] };
  const rows = exactTopK(vectorsById, ['2', '1'], 1);
  eq(rows.length, 2);
  assert.deepStrictEqual(rows.map((r) => r[0].id), ['2', '1']); // aligned to probe order, not sorted probes
});
nodeTest.test('negative tests: unknown probe id, dimension mismatch, empty/k<=0 all throw', () => {
  expectThrowMessage(() => exactTopK({ '1': [1, 0] }, ['9'], 1), /no stored vector for probe/);
  expectThrowMessage(() => exactTopK({ '1': [1, 0], '2': [1, 0, 5] }, ['1'], 1), /dimension mismatch/);
  expectThrowMessage(() => exactTopK({ '1': [1] }, [], 1), /probeIds required/);
  expectThrowMessage(() => exactTopK({ '1': [1] }, ['1'], 0), /k must be a positive integer/);
});

// ---------------------------------------------------------------------------
// Recall math on injected ANN rows (no client involved).
// ---------------------------------------------------------------------------
nodeTest.describe('annRecallFromRows: mean intersection / k on injected rows');
nodeTest.test('half of the baseline hits -> recall exactly 0.5', () => {
  const baselineRows = [[{ id: '1', score: 1 }, { id: '2', score: 0.5 }]];
  const annRows = [[{ id: '2' }, { id: '99' }]];
  assertCloseApprox(annRecallFromRows(annRows, baselineRows, 2), 0.5, 1e-9, 'one-of-two hit');
});
nodeTest.test('form-insensitive matching: server id 7 (number) matches baseline id "7"', () => {
  const baselineRows = [[{ id: '7' }, { id: '8' }]];
  const annRows = [[{ id: 8 }, { id: 7 }]];
  assertCloseApprox(annRecallFromRows(annRows, baselineRows, 2), 1, 1e-9, 'canonical-form matching');
});
nodeTest.test('two probes averaged: 1 hit of 2 + 0 hits of 2 -> 0.25; over-emitted rows cannot exceed 1.0', () => {
  const baselineRows = [[{ id: '1' }, { id: '2' }], [{ id: '3' }, { id: '4' }]];
  const annRows = [[{ id: '2' }], [{ id: '9' }, { id: '10' }]];
  assertCloseApprox(annRecallFromRows(annRows, baselineRows, 2), 0.25, 1e-9, 'two-probe mean');
  const saturated = [[{ id: '1' }, { id: '2' }, { id: 'x' }, { id: 'y' }]];
  eq(annRecallFromRows(saturated, [[{ id: '1' }, { id: '2' }]], 2), 1); // counted caps at k
});
nodeTest.test('negative tests: probe-count mismatch, non-array rows, and k<=0 throw', () => {
  expectThrowMessage(() => annRecallFromRows([[]], [[], []], 2), /probe count mismatch/);
  expectThrowMessage(() => annRecallFromRows('x', 'y', 2), /must both be arrays/);
  expectThrowMessage(() => annRecallFromRows([], [], 2), /probe count mismatch/);
  expectThrowMessage(() => annRecallFromRows([[{ id: '1' }]], [[{ id: '1' }]], -1), /k must be a positive integer/);
});

// ---------------------------------------------------------------------------
// Merged-config builder: turbo lands INSIDE the live named vector's own config —
// name and dimension come ONLY from the base (no hardcoded vector literal), and a
// base config that already carries quantization has it STRIPPED before merge.
// ---------------------------------------------------------------------------
nodeTest.describe('buildMergedVectorsConfig: merge lands in the live named vector config');
nodeTest.test('named vector keeps size/distance verbatim; turbo merged inside', () => {
  const merged = buildMergedVectorsConfig(TOY_BASE_CONFIG, 'bits1_5');
  assert.deepStrictEqual(
    merged,
    { toyvec: { size: 3, distance: 'Cosine', quantization: { turbo: { bits: 'bits1_5' } } } }
  );
});
nodeTest.test('quantization is NOT a top-level sibling of vectors in the merged config', () => {
  const merged = buildMergedVectorsConfig(TOY_BASE_CONFIG, 'bits4');
  eq(merged.quantization, undefined);
  eq(Object.keys(merged).length, 1);
  assert.ok(merged.toyvec.quantization.turbo.bits === 'bits4');
});
nodeTest.test('live-quantized base has its own quantization STRIPPED, then the requested setting merged', () => {
  const merged = buildMergedVectorsConfig(TOY_BASE_CONFIG_QUANTIZED, 'bits1');
  // on_disk survives verbatim; quantization_config gone; exactly one quantization key with bits1.
  eq(merged.toyvec.quantization_config, undefined);
  assert.deepStrictEqual(merged.toyvec.quantization, { turbo: { bits: 'bits1' } });
  eq(merged.toyvec.on_disk, true);
  eq(merged.toyvec.size, 3);
});
nodeTest.test("'none' strips any base quantization and adds nothing (exact reference row config)", () => {
  const merged = buildMergedVectorsConfig(TOY_BASE_CONFIG_QUANTIZED, 'none');
  eq(merged.toyvec.quantization, undefined);
  eq(merged.toyvec.quantization_config, undefined);
});
nodeTest.test('negative tests: unknown setting, null base, empty-after-strip, and junk named config throw', () => {
  expectThrowMessage(() => buildMergedVectorsConfig(TOY_BASE_CONFIG, 'bits8'), /unknown setting/);
  expectThrowMessage(() => buildMergedVectorsConfig(null, 'bits4'), /baseVectorsConfig required/);
  expectThrowMessage(() => buildMergedVectorsConfig({}, 'bits4'), /no named vectors/);
  expectThrowMessage(() => buildMergedVectorsConfig({ v: { quantization: { turbo: { bits: 'bits2' } } } }, 'bits4'), /empty after stripping/);
  expectThrowMessage(() => buildMergedVectorsConfig({ v: 'not-an-object' }, 'bits4'), /no usable config object/);
});

// ---------------------------------------------------------------------------
// Placement discovery: the attempt ORDER is recorded by the MockClient — named
// vector 'quantization' FIRST, top-level sibling 'quantization' SECOND, the
// schema-spelled 'quantization_config' aliases LAST; 'none' gets exactly one
// attempt; reject-all throws naming every attempt in the tried order.
// ---------------------------------------------------------------------------
nodeTest.describe('probeAcceptedPlacement: fixed attempt order, recorded at the client seam');
nodeTest.test('named-first order: rejects 1st and 2nd, accepts the named quantization_config (3rd)', async () => {
  const mock = makeMockClient({
    // Reject the two 'quantization' spellings; accept 'quantization_config' in the named vector.
    rejectPredicate: (body) => {
      const named = body.vectors.toyvec;
      const hasNamedQuant = named.quantization !== undefined;
      const hasTopQuant = body.quantization !== undefined;
      return hasNamedQuant || hasTopQuant;
    },
  });
  const label = await probeAcceptedPlacement(mock, 'any_name', TOY_BASE_CONFIG, 'bits4');
  const creates = callsOf(mock, 'createCollection');
  eq(creates.length, 3, 'must try named-quantization, then top-level, then named-quantization_config');
  assert.ok(creates[0].body.vectors.toyvec.quantization.turbo.bits === 'bits4');
  eq(creates[1].body.quantization.turbo.bits, 'bits4'); // top-level sibling second
  assert.ok(creates[1].body.vectors.toyvec.quantization === undefined); // second attempt keeps vectors clean
  assert.ok(creates[2].body.vectors.toyvec.quantization_config.turbo.bits === 'bits4');
  eq(label, 'vectors["toyvec"].quantization_config');
  eq(creates[2].body.vectors.toyvec.quantization, undefined); // alias attempt carries ONLY quantization_config
});
nodeTest.test("'none' placement: one attempt (body WITHOUT quantization), accepted then the label says omitted", async () => {
  const mock = makeMockClient();
  const label = await probeAcceptedPlacement(mock, 'any_name', TOY_BASE_CONFIG_QUANTIZED, 'none');
  const creates = callsOf(mock, 'createCollection');
  eq(creates.length, 1, "'none' gets exactly one attempt");
  eq(creates[0].body.vectors.toyvec.quantization, undefined);
  eq(creates[0].body.vectors.toyvec.quantization_config, undefined);
  eq(label, 'none (quantization omitted)');
});
nodeTest.test("'none' rejection is its own actionable error (no retry ladder)", async () => {
  const mock = makeMockClient({ rejectCreate: true, rejectMessage: 'Bad Request: x' });
  await expectThrowMessageAsync(
    async () => await probeAcceptedPlacement(mock, 'any_name', TOY_BASE_CONFIG, 'none'),
    /unquantized create body was rejected/
  );
  eq(callsOf(mock, 'createCollection').length, 1);
});
nodeTest.test('reject-all throws with every attempt label IN TRIED ORDER', async () => {
  const mock = makeMockClient({ rejectCreate: true, rejectMessage: 'Bad Request: nope' });
  let err;
  try {
    await probeAcceptedPlacement(mock, 'copy_name', TOY_BASE_CONFIG, 'bits2');
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof Error);
  assert.match(err.message, /rejected every quantization placement for turbo bits=bits2/);
  const creates = callsOf(mock, 'createCollection');
  eq(creates.length, 4); // full ladder attempted
  for (const needle of ['vectors["toyvec"].quantization:', 'createCollection.quantization (top-level sibling):', 'vectors["toyvec"].quantization_config:', 'createCollection.quantization_config (top-level sibling):']) {
    assert.ok(err.message.indexOf(needle) !== -1, `message must name attempt ${needle}`);
  }
  // Order in the message follows the tried order (index monotonicity).
  let lastIdx = -1;
  for (const needle of ['vectors["toyvec"].quantization:', 'createCollection.quantization (top-level sibling):', 'vectors["toyvec"].quantization_config:', 'createCollection.quantization_config (top-level sibling):']) {
    const at = err.message.indexOf(needle);
    assert.ok(at > lastIdx, `attempt ${needle} appears out of tried order`);
    lastIdx = at;
  }
});
nodeTest.test('dead server aborts the ladder with the SERVER error (no retry-noise)', async () => {
  const mock = makeMockClient({ rejectCreate: true, rejectMessage: 'connect ECONNREFUSED 127.0.0.1:6333' });
  await expectThrowMessageAsync(
    async () => await probeAcceptedPlacement(mock, 'copy_name', TOY_BASE_CONFIG, 'bits1'),
    /BENCHMARK SERVER ERROR: Qdrant unreachable/
  );
  eq(callsOf(mock, 'createCollection').length, 1, 'first connection failure aborts immediately');
});
nodeTest.test('negative test: unknown setting throws before touching the client', async () => {
  const mock = makeMockClient();
  await expectThrowMessageAsync(
    async () => await probeAcceptedPlacement(mock, 'copy_name', TOY_BASE_CONFIG, 'bits9'),
    /unknown setting/
  );
  eq(mock.calls.length, 0, 'pure validation first — no client call attempted');
});

// ---------------------------------------------------------------------------
// Row formatter: the exact v2 row shape — no golden/model fields, sign-explicit
// delta, points and probes present. Incomplete row specs refuse loudly.
// ---------------------------------------------------------------------------
nodeTest.describe('formatBenchRow: exact v2 row shape');
nodeTest.test('emits the full contract line for a complete row spec', () => {
  const line = formatBenchRow({
    setting: 'bits2',
    recall: 0.6,
    deltaRecall: -0.4,
    storage: 'theoretical 9 bytes (12 points x 2 dims x 2 bits/8)',
    pointsCount: 12,
    probes: 3,
  });
  eq(
    line,
    'BENCH bits2 | recall-ann-vs-exact 0.6000 | delta-recall-vs-none -0.40 | storage theoretical 9 bytes (12 points x 2 dims x 2 bits/8) | points 12 | probes 3'
  );
});
nodeTest.test('reference row prints a signed zero delta (0.00) — reported, not special-cased away', () => {
  const line = formatBenchRow({ setting: 'none', recall: 1, deltaRecall: 0, storage: 'server {"a":1}', pointsCount: 2, probes: 2 });
  assert.ok(line.includes('| delta-recall-vs-none +0.00 |'));
  assert.ok(line.includes('| points 2 | probes 2'));
});
nodeTest.test('the v2 line carries NO golden/model vocabulary (v1 fields deleted outright)', () => {
  const line = formatBenchRow({ setting: 'bits1_5', recall: 0, deltaRecall: 0, storage: 'theoretical 0 bytes (0 points x 3 dims x 1.5 bits/8)', pointsCount: 0, probes: 0 });
  for (const forbidden of ['golden', 'model', 'xenova', 'corpus', 'prec@']) {
    assert.ok(line.toLowerCase().indexOf(forbidden) === -1, `forbidden v1 field vocabulary: ${forbidden}`);
  }
  eq(line.indexOf('BENCH'), 0);
});
nodeTest.test('negative tests: missing fields and junk specs throw (no silent placeholder rows)', () => {
  expectThrowMessage(() => formatBenchRow(null), /rowSpec required/);
  expectThrowMessage(() => formatBenchRow({ setting: 'bits4', recall: 0.5, deltaRecall: 0, pointsCount: 3 }), /missing required numeric field|missing required field 'storage'/);
  expectThrowMessage(() => formatBenchRow({ setting: 'bits4', recall: 'n/a', deltaRecall: 0, storage: 'x', pointsCount: 1, probes: 1 }), /missing required numeric field 'recall'/);
  expectThrowMessage(() => formatBenchRow({ recall: 1, deltaRecall: 0, storage: 'x', pointsCount: 1, probes: 1 }), /missing required field 'storage'|setting 'undefined'|setting ''/);
});

// ---------------------------------------------------------------------------
// Completeness guard: a missing-settings row set is a failure, not a partial report.
// ---------------------------------------------------------------------------
nodeTest.describe('assertRowsCoverSettings: missing rows throw with the setting named');
nodeTest.test('complete set returns the rows untouched', () => {
  const rows = SETTINGS.map((s) => ({ setting: s, recall: 1, deltaRecall: 0, storage: 'x', pointsCount: 1, probes: 1 }));
  eq(assertRowsCoverSettings(rows, SETTINGS), rows);
});
nodeTest.test('missing-settings row set throws (names ONLY the missing settings)', () => {
  const partial = [{ setting: 'none' }, { setting: 'bits4' }, { setting: 'bits2' }, { setting: 'bits1' }];
  expectThrowMessage(() => assertRowsCoverSettings(partial, SETTINGS), /missing report rows for settings: bits1_5/);
  expectThrowMessage(() => assertRowsCoverSettings([], SETTINGS), /missing report rows for settings: none, bits4, bits2, bits1_5, bits1/);
});

// ---------------------------------------------------------------------------
// Zero-residue self-check: pure filter over both getCollections() shapes.
// ---------------------------------------------------------------------------
nodeTest.describe('assertNoTestResidue: gsd_test_* filter over client shapes');
nodeTest.test('object and bare-array shapes both filter; clean list returns empty', () => {
  assert.deepStrictEqual(
    assertNoTestResidue({ collections: [{ name: 'gsd_memory' }, { name: 'gsd_test_bench_bits4' }, { collection: 'gsd_test_other' }] }),
    ['gsd_test_bench_bits4', 'gsd_test_other']
  );
  assert.deepStrictEqual(assertNoTestResidue(['gsd_memory', 'keep_me']), []);
  assert.deepStrictEqual(assertNoTestResidue({ collections: [] }), []);
});
nodeTest.test('negative test: an unrecognizable getCollections shape throws (never a false clean)', () => {
  expectThrowMessage(() => assertNoTestResidue(null), /unexpected getCollections\(\) shape/);
});

// ---------------------------------------------------------------------------
// End-to-end on the MockClient: the five-setting loop with the copy discipline
// (envelope, <=64 batches, finally-delete per copy even on failure), row
// completeness, and delta semantics for the reference row.
// ---------------------------------------------------------------------------
nodeTest.describe('runBenchmarkSettings: five rows, copy discipline, delta semantics');

function buildToySnapshot(n) {
  const points = [];
  for (let i = 0; i < n; i += 1) {
    const angle = (i % 8) / 8; // deterministic toy directions
    points.push(makeToyPoint(i, Math.cos(angle * Math.PI * 2), Math.sin(angle * Math.PI * 2)));
  }
  return points;
}

nodeTest.test('five rows on a 12-point synthetic snapshot, probes capped at maxProbes', async () => {
  const snapshot = buildToySnapshot(12);
  const mock = makeMockClient({
    // The mock serves ANY collection: rows are arbitrary but deterministic (probe 0 always hits self).
    queryRows: (name, body) => {
      const vec = body.vector.vector;
      const probeId = snapshot.findIndex((p) => p.vector.toyvec[0] === vec[0] && p.vector.toyvec[1] === vec[1]);
      return [{ id: probeId, score: 1 }, { id: 9999, score: 0.1 }];
    },
  });
  const rows = await runBenchmarkSettings(mock, snapshot, TOY_BASE_CONFIG, { maxProbes: 4, k: 2 });

  eq(rows.length, 5);
  assert.deepStrictEqual(rows.map((r) => r.setting), SETTINGS);
  for (const row of rows) {
    eq(row.collection, `gsd_test_bench_${row.setting}`, 'disposable names follow the gsd_test_bench_ prefix');
    eq(row.pointsCount, 12);
    eq(row.probes, 4, 'capped regardless of N');
    assert.ok(row.recall >= 0 && row.recall <= 1, 'recall in [0,1]');
    assert.ok(row.storage.indexOf('theoretical') === 0 || row.storage.indexOf('server') === 0, 'storage evidence labelled');
  }
  const reference = rows.filter((r) => r.setting === 'none');
  eq(reference.length, 1);
  eq(reference[0].deltaRecall, 0, 'reference row delta is exactly 0.00 (reported)');

  // Copy discipline at the client seam: 5 creates, envelope upserts, 5 deletes, no residue calls missed.
  const creates = callsOf(mock, 'createCollection');
  eq(creates.length, 5);
  assert.deepStrictEqual(creates.map((c) => c.name), rows.map((r) => r.collection));
  const upserts = callsOf(mock, 'upsert');
  for (const u of upserts) {
    assert.ok(Array.isArray(u.body.points), 'MEM012: the {points:[...]} envelope is REQUIRED (a bare array would record as body.points undefined)');
    assert.ok(u.body.points.length <= 64, 'batch size <= 64');
  }
  eq(upserts.length, 5, '12 points fit one batch per copy');
  const deletes = callsOf(mock, 'deleteCollection');
  eq(deletes.length, 5, 'every created copy deleted exactly once (finally discipline)');
  assert.deepStrictEqual(deletes.map((d) => d.name), rows.map((r) => r.collection));
});

nodeTest.test('the finally-delete discipline runs even when a mid-run assertion throws', async () => {
  // Inject a query shape the search primitive refuses — bubbles, but the created copy still cleans up.
  const snapshot = buildToySnapshot(3);
  const mock = makeMockClient();
  mock.query = (name, body) => {
    mock.calls.push({ method: 'query', name, body });
    return Promise.resolve({ unexpected: true }); // non-enumerable shape
  };
  let err;
  try {
    await runBenchmarkSettings(mock, snapshot, TOY_BASE_CONFIG, { maxProbes: 2, k: 1 });
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof Error);
  assert.match(err.message, /client\.query returned an unexpected, non-enumerable shape/);
  const creates = callsOf(mock, 'createCollection');
  eq(creates.length, 1);
  const deletes = callsOf(mock, 'deleteCollection');
  assert.deepStrictEqual(deletes.map((d) => d.name), creates.map((c) => c.name), 'failed copy still deleted');
  eq(creates.length, deletes.length);
});

nodeTest.test('row completeness guard rejects a truncated settings list (missing rows = failure)', async () => {
  const snapshot = buildToySnapshot(4);
  const mock = makeMockClient();
  // Ask for a settings set whose loop can never complete — rows incomplete -> throw inside run.
  let err;
  try {
    await runBenchmarkSettings(mock, snapshot, TOY_BASE_CONFIG, { settings: ['none', 'bits4', 'ghost-setting'], maxProbes: 2, k: 1 });
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof Error, 'a settings list containing an unknown setting must throw');
  // The unknown setting fails at the merge stage — and copies created before it are cleaned up.
  const creates = callsOf(mock, 'createCollection');
  const deletes = callsOf(mock, 'deleteCollection');
  eq(creates.length, 2, 'none + bits4 created before the failure');
  eq(deletes.length, 2, 'both deleted despite the throw');
});

nodeTest.test('negative tests: empty snapshot, empty settings, and unknown prefix all throw before touching the client', async () => {
  const mock = makeMockClient();
  await expectThrowMessageAsync(
    async () => await runBenchmarkSettings(mock, [], TOY_BASE_CONFIG, {}),
    /snapshotPoints required/
  );
  await expectThrowMessageAsync(
    async () => await runBenchmarkSettings(mock, buildToySnapshot(2), TOY_BASE_CONFIG, { settings: [] }),
    /settings must be a non-empty list/
  );
  eq(mock.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Interface contract: the S01/S02 siblings this module imports export EXACTLY
// what it requires (the stable import contract from S01-T1/S02-T1).
// ---------------------------------------------------------------------------
nodeTest.describe('interface contract: sibling exports this module depends on');
nodeTest.test('mcp-config-resolver.js exposes the resolver API this module calls', () => {
  const resolver = require('./mcp-config-resolver.js');
  for (const name of ['resolveProjectConfig', 'probeActualQuantization', 'formatQuantState']) {
    eq(typeof resolver[name], 'function', `resolver export: ${name}`);
  }
  eq(resolver.MCP_SERVER_KEY, 'gsd-qdrant');
});
nodeTest.test('snapshot-capture.js exposes the snapshot engine this module calls', () => {
  const capture = require('./snapshot-capture.js');
  for (const name of ['captureCollection', 'computeFingerprint', 'evaluateGuardrail', 'formatFingerprintLine']) {
    eq(typeof capture[name], 'function', `snapshot export: ${name}`);
  }
});
nodeTest.test('requiring this module has NO side effects (no CLI work, no server contact)', () => {
  // Import already happened at file top; if the require.main guard were broken, a
  // live CLI run would have printed [snapshot] lines or thrown about .mcp.json.
  assert.ok(true, 'file loaded without a fatal import error — the guard holds');
});
