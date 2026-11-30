'use strict';

/*
 * dev/snapshot-capture.test.js — contract proof for M003/S02/S02-T1 + S02-T2 (snapshot engine cores
 *
 * Run: node --test dev/snapshot-capture.test.js
 *
 * Deterministic and SELF-CONTAINED: NO live Qdrant server, NO reading of the real
 * project .mcp.json — every input is synthetic inline data. The client seam is a
 * MockClient literal that records EVERY call it receives, so the read-only contract
 * on the source collection (getCollection + scroll ONLY — never update/delete/upsert)
 * and the copy contract ({points:[...]} envelope, <=64-sized batches, verbatim id/payload/vector
 * pass-through, deleteCollection exactly once even on failure) are provable without a server.
 * S02-T2 extends THIS file with the extended-copy (verifyCallback) contract; it grows alongside.
 *
 * Imports only './snapshot-capture.js' by relative path (sibling in dev/).
 */

const nodeTest = require('node:test');
const assert = require('node:assert');

const capture = require('../dev/snapshot-capture.js');
const { captureCollection, computeFingerprint, evaluateGuardrail, copyPointsToDisposable, formatFingerprintLine } = capture;

// Small helper: assert a call throws AND the message matches a regex. assert.throws
// with a RegExp matcher also tests error .name, which is brittle here — so capture
// the error explicitly and match its .message (the greppable failure-line shape).
async function expectThrowMessage(asyncFn, re) {
  let err;
  try {
    await asyncFn();
  } catch (e) {
    err = e;
  }
  assert.ok(err && err instanceof Error, 'expected an Error to be thrown');
  assert.match(err.message, re);
}

// ---------------------------------------------------------------------------
// Synthetic fixtures — the shapes the real server emits (named vector "bge-m3-1024",
// config WITHOUT created_at per D031/MEM069) but at toy scale, fully inline.
// ---------------------------------------------------------------------------
const SYNTH_CONFIG = {
  params: {
    vectors: { 'bge-m3-1024': { size: 1024, distance: 'Cosine' } },
  },
  committed: 0,
};

// A config with the SAME content but keys inserted in a different order — the configHash
// must be identical (sortKeysDeep contract).
const SYNTH_CONFIG_SHUFFLED = {
  committed: 0,
  params: { vectors: { 'bge-m3-1024': { distance: 'Cosine', size: 1024 } } },
};

function makePoint(id, marker) {
  return {
    id,
    payload: { seq: Number(id), marker },
    vector: { 'bge-m3-1024': [Number(id) * 0.5, 0.25, -0.75] },
  };
}

const POINTS_ASC = [makePoint(10, 'a'), makePoint(2, 'b'), makePoint(7, 'c'), makePoint(11, 'd')];
const POINTS_PERMUTED = [makePoint(11, 'd'), makePoint(7, 'c'), makePoint(10, 'a'), makePoint(2, 'b')];
// Mixed id FORMS — '10' vs 10 must canonicalize to the same BigInt string.
const POINTS_STRING_IDS = [
  { id: '10', payload: { seq: 10, marker: 'a' }, vector: { 'bge-m3-1024': [5, 0.25, -0.75] } },
  { id: '2', payload: { seq: 2, marker: 'b' }, vector: { 'bge-m3-1024': [1, 0.25, -0.75] } },
  { id: 7, payload: { seq: 7, marker: 'c' }, vector: { 'bge-m3-1024': [3.5, 0.25, -0.75] } },
  { id: '11', payload: { seq: 11, marker: 'd' }, vector: { 'bge-m3-1024': [5.5, 0.25, -0.75] } },
];
const POINTS_CHANGED_ID = [makePoint(10, 'a'), makePoint(3, 'b'), makePoint(7, 'c'), makePoint(11, 'd')];

// ---------------------------------------------------------------------------
// MockClient: the client seam. Records every call; scroll() returns scripted
// pages ([{points, next_page_offset}] x3, the last terminating with null).
// ---------------------------------------------------------------------------
function scriptedPages(pageSizes, idStart) {
  let id = idStart;
  const pages = pageSizes.map((size) => {
    const points = [];
    for (let k = 0; k < size; k++) {
      points.push(makePoint(id++, `page`));
    }
    return points;
  });
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    out.push({ points: pages[i], next_page_offset: i + 1 < pages.length ? String(i + 1) : null });
  }
  return out;
}

function makeMockClient(script, extra = {}) {
  const calls = [];
  const client = {
    getCollection: (name) => {
      calls.push({ op: 'getCollection', name });
      return {
        // CollectionInfo shape: config + points_count, NO created_at (D031/MEM069).
        config: (extra.config !== undefined ? extra.config : SYNTH_CONFIG),
        points_count: (extra.declared != null ? extra.declared : script.reduce((n, p) => n + p.points.length, 0)),
      };
    },
    scroll: (name, req) => {
      calls.push({ op: 'scroll', name, req });
      if (client._page >= script.length) throw new Error('mock scroll exhausted: infinite-loop guard');
      return script[client._page++];
    },
    _page: 0,
  };
  return { client, calls };
}

// ---------------------------------------------------------------------------
// Interface contract (S03's import contract): exactly the five exports, as functions.
// ---------------------------------------------------------------------------
nodeTest.describe('export surface: exactly the five contract functions');
nodeTest.test('all five exports are functions', () => {
  for (const name of ['captureCollection', 'computeFingerprint', 'evaluateGuardrail', 'copyPointsToDisposable', 'formatFingerprintLine']) {
    assert.strictEqual(typeof capture[name], 'function', `${name} must be exported`);
  }
  assert.deepStrictEqual(
    Object.keys(capture),
    ['captureCollection', 'computeFingerprint', 'evaluateGuardrail', 'copyPointsToDisposable', 'formatFingerprintLine'],
    'no extra exports beyond the contract',
  );
});
nodeTest.test('captureCollection and copyPointsToDisposable are async (client seam)', () => {
  assert.strictEqual(capture.captureCollection.constructor?.name, 'AsyncFunction');
  assert.strictEqual(capture.copyPointsToDisposable.constructor?.name, 'AsyncFunction');
});

// ---------------------------------------------------------------------------
// Fingerprint stability + BigInt id canonicalization (pure, synthetic).
// ---------------------------------------------------------------------------
nodeTest.describe('computeFingerprint: order-insensitive id hash');
nodeTest.test('permuting input order changes nothing', () => {
  const a = computeFingerprint({ config: SYNTH_CONFIG, points_count: 4 }, POINTS_ASC);
  const b = computeFingerprint({ config: SYNTH_CONFIG, points_count: 4 }, POINTS_PERMUTED);
  assert.strictEqual(a.idHash, b.idHash);
  assert.strictEqual(a.configHash, b.configHash);
  assert.strictEqual(a.fingerprint, b.fingerprint);
});

nodeTest.test('changing one id changes the id hash', () => {
  const a = computeFingerprint({ config: SYNTH_CONFIG, points_count: 4 }, POINTS_ASC);
  const c = computeFingerprint({ config: SYNTH_CONFIG, points_count: 4 }, POINTS_CHANGED_ID);
  assert.notStrictEqual(a.idHash, c.idHash);
});

nodeTest.test('changing a config field changes the config hash', () => {
  const tampered = {
    params: { vectors: { 'bge-m3-1024': { size: 512, distance: 'Cosine' } } },
    committed: 0,
  };
  const a = computeFingerprint({ config: SYNTH_CONFIG, points_count: 4 }, POINTS_ASC);
  const b = computeFingerprint({ config: tampered, points_count: 4 }, POINTS_ASC);
  assert.notStrictEqual(a.configHash, b.configHash);
});

nodeTest.test('key insertion order does NOT change the config hash (sortKeysDeep)', () => {
  const a = computeFingerprint({ config: SYNTH_CONFIG, points_count: 4 }, POINTS_ASC);
  const b = computeFingerprint({ config: SYNTH_CONFIG_SHUFFLED, points_count: 4 }, POINTS_ASC);
  assert.strictEqual(a.configHash, b.configHash);
});

nodeTest.test('BigInt canonicalization: string/number id forms hash identically', () => {
  const numeric = computeFingerprint({ config: SYNTH_CONFIG, points_count: 4 }, POINTS_ASC);
  const mixed = computeFingerprint({ config: SYNTH_CONFIG, points_count: 4 }, POINTS_STRING_IDS);
  assert.strictEqual(numeric.idHash, mixed.idHash);
});

nodeTest.test('fingerprint string shape is points=/ids=/config= printable', () => {
  const fp = computeFingerprint({ config: SYNTH_CONFIG, points_count: 4 }, POINTS_ASC);
  assert.match(fp.fingerprint, /^points=4 ids=[0-9a-f]{64} config=[0-9a-f]{64}$/);
  assert.strictEqual(fp.pointsCount, 4);
  assert.strictEqual(formatFingerprintLine(fp), `[snapshot] fingerprint ${fp.fingerprint}`);
});

// ---------------------------------------------------------------------------
// Guardrail boundaries (pure): 287/2000 below-min naming BOTH numbers; 2000 and 2001 pass.
// ---------------------------------------------------------------------------
nodeTest.describe('evaluateGuardrail: boundaries and default min');
nodeTest.test('287 < default 2000 -> ok:false, reason names both numbers', () => {
  const got = evaluateGuardrail(287);
  assert.strictEqual(got.ok, false);
  assert.strictEqual(got.minPoints, 2000);
  assert.match(got.reason, /points=287.*min=2000/);
});

nodeTest.test('2000 with min 2000 -> ok:true (boundary is inclusive)', () => {
  const got = evaluateGuardrail(2000, 2000);
  assert.strictEqual(got.ok, true);
  assert.strictEqual(got.minPoints, 2000);
  assert.match(got.reason, /points=2000 >= min=2000/);
});

nodeTest.test('2001 -> ok:true', () => {
  const got = evaluateGuardrail(2001, 2000);
  assert.strictEqual(got.ok, true);
});

nodeTest.test('non-numeric count throws loudly', async () => {
  await expectThrowMessage(async () => evaluateGuardrail('many', 2000), /non-numeric inputs/);
});

// ---------------------------------------------------------------------------
// captureCollection against the MockClient seam: pages to completion, collects the
// DECLARED count, NEVER issues delete/upsert/update on the source, keeps vectors.
// ---------------------------------------------------------------------------
nodeTest.describe('captureCollection: paged scroll via MockClient');
nodeTest.test('pages three scripted pages to completion, count == declared', async () => {
  const script = scriptedPages([256, 256, 90], 0); // 602 points across three pages
  const { client, calls } = makeMockClient(script);
  const { points, info } = await captureCollection(client, 'synthetic_source');

  assert.strictEqual(info.points_count, 602);
  assert.strictEqual(points.length, 602);

  // Read-only contract on the source: ONLY getCollection + scroll appear.
  const ops = new Set(calls.map((c) => c.op));
  assert.deepStrictEqual([...ops], ['getCollection', 'scroll']);
  assert.strictEqual(calls.filter((c) => c.op === 'getCollection').length, 1, 'exactly one getCollection');
  for (const c of calls) assert.strictEqual(c.name, 'synthetic_source');

  // Every captured point keeps its vector (with_vector: true round-trip) and page limit was used.
  assert.ok(points.every((p) => p.vector && p.vector['bge-m3-1024']), 'all vectors preserved');
  const scrollReqs = calls.filter((c) => c.op === 'scroll');
  assert.strictEqual(scrollReqs.length, 3);
  assert.ok(scrollReqs.every((c) => c.req.limit === 256 && c.req.with_vector === true));
});

nodeTest.test('collected != declared throws the incomplete-snapshot message', async () => {
  const script = scriptedPages([256, 256, 90], 0); // 602 points returned
  const { client } = makeMockClient(script, { declared: 603 }); // server DECLARED 603
  await expectThrowMessage(
    async () => await captureCollection(client, 'synthetic_source'),
    /^snapshot incomplete: collected 602 != declared 603$/,
  );
});

nodeTest.test('getCollection with no usable info throws loudly', async () => {
  const { client } = makeMockClient([], { declared: 0, config: null });
  await expectThrowMessage(
    async () => await captureCollection(client, 'synthetic_source'),
    /no usable CollectionInfo/,
  );
});

nodeTest.test('empty declared-zero collection captures zero points without scrolling twice', async () => {
  const script = [{ points: [], next_page_offset: null }];
  const { client, calls } = makeMockClient(script, { declared: 0 });
  const { points } = await captureCollection(client, 'synthetic_source');
  assert.strictEqual(points.length, 0);
  assert.strictEqual(calls.filter((c) => c.op === 'scroll').length, 1, 'single terminating scroll page');
});

// ---------------------------------------------------------------------------
// Strict copy-path mock: createCollection body {vectors: params verbatim}, upsert
// envelope {points:[...]} in <=64 batches, verbatim ids/payload/vectors, deleteCollection
// exactly once — even when an injected upsert batch throws (finally path).
// ---------------------------------------------------------------------------
function makeStrictCopyMock(batchSize, failOnBatch) {
  const seen = { create: [], upsert: [], delete: 0 };
  const allPoints = Array.from({ length: batchSize * 3 + 7 }, (_, i) => makePoint(i, `pt-${i}`));
  const client = {
    createCollection: (name, body) => { seen.create.push({ name, body }); },
    upsert: (name, body) => {
      seen.upsert.push(body);
      if (seen.upsert.length === failOnBatch) throw new Error('injected upsert failure');
    },
    deleteCollection: (name) => { seen.delete++; },
  };
  return { client, seen, allPoints };
}

nodeTest.describe('copyPointsToDisposable: strict mock contract');
nodeTest.test('createCollection body mirrors vectors verbatim; upsert uses the points envelope', async () => {
  const vectors = { 'bge-m3-1024': { size: 1024, distance: 'Cosine' } };
  const { client, seen, allPoints } = makeStrictCopyMock(64, -1); // no injected failure
  const copied = await copyPointsToDisposable(client, 'gsd_test_snapshot_x', allPoints, vectors);

  assert.strictEqual(copied, allPoints.length);
  assert.strictEqual(seen.create.length, 1);
  assert.deepStrictEqual(seen.create[0].body, { vectors }); // {vectors: params verbatim}

  const batches = seen.upsert;
  assert.strictEqual(batches.length, Math.ceil(allPoints.length / 64));
  assert.ok(batches.every((b) => Object.keys(b).join() === 'points' && Array.isArray(b.points) && b.points.length <= 64));
  const upsertedIds = batches.flatMap((b) => b.points.map((p) => BigInt(p.id)));
  upsertedIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepStrictEqual(upsertedIds, allPoints.map((p) => BigInt(p.id)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  // Payload/vector JSON identical per id (verbatim pass-through, no re-embedding).
  const byId = new Map(allPoints.map((p) => [BigInt(p.id), p]));
  for (const batch of batches) {
    for (const p of batch.points) {
      const original = byId.get(BigInt(p.id));
      assert.strictEqual(JSON.stringify(p.payload), JSON.stringify(original.payload));
      assert.strictEqual(JSON.stringify(p.vector), JSON.stringify(original.vector));
    }
  }
  assert.strictEqual(seen.delete, 1, 'deleteCollection exactly once on the success path');
});

nodeTest.test('finally-delete runs exactly once even when an upsert batch throws', async () => {
  const vectors = { 'bge-m3-1024': { size: 1024, distance: 'Cosine' } };
  const { client, seen, allPoints } = makeStrictCopyMock(64, 2); // 2nd upsert batch throws
  await expectThrowMessage(
    async () => await copyPointsToDisposable(client, 'gsd_test_snapshot_x', allPoints, vectors),
    /injected upsert failure/,
  );
  assert.strictEqual(seen.delete, 1, 'cleanup still ran exactly once on the failure path');
  assert.strictEqual(seen.upsert.length, 2, 'stopped at the failing batch');
});

nodeTest.test('missing vectorsConfig throws (copy mirrors info.config.params.vectors)', async () => {
  const { client, seen, allPoints } = makeStrictCopyMock(64, -1);
  await expectThrowMessage(
    async () => await copyPointsToDisposable(client, 'gsd_test_snapshot_x', allPoints, undefined),
    /vectorsConfig required/,
  );
  assert.strictEqual(seen.create.length, 0, 'nothing created');
});

// ---------------------------------------------------------------------------
// S02-T2 extended copy contract: OPTIONAL verifyCallback(targetName) runs AFTER the last
// upsert batch and BEFORE the finally-delete (a throwing callback still gets finally cleanup,
// which is exactly the seam the LIVE demo relies on); OMITTED keeps behavior identical to
// the pre-extension 4-arg form — proven here AND by the strict tests above.
// This recorder mock logs every client call in strict sequence, so the ORDER of the
// extended contract is pinned (not just per-operation counts).
// ---------------------------------------------------------------------------
nodeTest.describe('copyPointsToDisposable: S02-T2 extended verifyCallback contract');

// Shared fixtures for the order tests: a recorder mock that logs EVERY client call in strict
// sequence (so the ORDER of the extended contract is pinned, not just per-operation counts),
// and 201 points -> FOUR upsert batches (64/64/64/9), which makes "callback after the
// LAST batch" distinguishable from "after the first".
function makeOrderRecorder() {
  const order = [];
  const client = {
    createCollection: (name) => { order.push('create'); },
    upsert: (name, body) => { order.push('upsert'); },
    deleteCollection: (name) => { order.push('delete'); },
  };
  return { order, client };
}
const CALLBACK_VECTORS = { 'bge-m3-1024': { size: 1024, distance: 'Cosine' } };
const CALLBACK_POINTS = Array.from({ length: 201 }, (_, i) => makePoint(i, `cb-${i}`));

nodeTest.test('callback runs exactly once, after the FINAL batch and BEFORE delete (strict order)', async () => {
  const { order, client } = makeOrderRecorder();
  let sawTargetName;
  let callbackRuns = 0;
  const callback = (targetName) => {
    callbackRuns++;
    sawTargetName = targetName;
    order.push('verify');
  };

  await copyPointsToDisposable(client, 'gsd_test_copy_target', CALLBACK_POINTS, CALLBACK_VECTORS, callback);

  // create, 4 batched upserts, THEN verify, THEN delete — verify sits between the last
  // batch and the cleanup, exactly once, and receives the target name.
  assert.deepStrictEqual(
    order,
    ['create', 'upsert', 'upsert', 'upsert', 'upsert', 'verify', 'delete'],
    'strict order: callback after the FINAL batch and BEFORE delete — never elsewhere',
  );
  assert.strictEqual(callbackRuns, 1, 'callback invoked exactly once');
  assert.strictEqual(sawTargetName, 'gsd_test_copy_target', 'callback receives the target name');
});

nodeTest.test('omitted callback keeps behavior identical — no verify step, delete exactly once', async () => {
  const { order, client } = makeOrderRecorder();

  await copyPointsToDisposable(client, 'gsd_test_copy_target', CALLBACK_POINTS, CALLBACK_VECTORS);

  // Identical to the pre-extension 4-arg sequence: no 'verify' ever appears, cleanup once.
  assert.deepStrictEqual(order, ['create', 'upsert', 'upsert', 'upsert', 'upsert', 'delete']);
});

nodeTest.test('throwing async callback still gets finally cleanup; error bubbles intact', async () => {
  const { order, client } = makeOrderRecorder();
  const failing = async (targetName) => {
    // Await FIRST: proves the copy path AWAITS the callback (the live demo's callback
    // does client.getCollection awaits itself). Then throw — cleanup must still run.
    await Promise.resolve();
    order.push('verify');
    throw new Error('verify callback failed: target points_count mismatch');
  };

  const points65 = Array.from({ length: 65 }, (_, i) => makePoint(i, 'cb')); // -> 2 batches (64/1)
  let thrown;
  try {
    await copyPointsToDisposable(client, 'gsd_test_copy_fail', points65, CALLBACK_VECTORS, failing);
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown instanceof Error, 'callback error must bubble to the caller');
  assert.match(thrown.message, /verify callback failed/);
  assert.deepStrictEqual(
    order,
    ['create', 'upsert', 'upsert', 'verify', 'delete'],
    'finally cleanup ran exactly once despite the callback throw — zero residue on the failure path',
  );
});
