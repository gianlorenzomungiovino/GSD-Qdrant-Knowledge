'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { bm25Rescore } = require('../src/bm25-rescore');
const { calculateCompositeScore } = require('../src/re-ranking');

// ── Offline contract tests: no Qdrant server, no .gsd/ dependency ──────────

test('bm25Rescore: stub returns scored points → normalized bounded map', async () => {
  const client = {
    async query(collection, args) {
      // echo the request shape so the contract pins the verified client form
      assert.strictEqual(collection, 'coll');
      assert.deepStrictEqual(args.query, { text: 'q' });
      assert.strictEqual(args.using, 'content');
      assert.deepStrictEqual(args.filter, { must: [{ has_id: ['a', 'b'] }] });
      assert.strictEqual(args.with_payload, true);
      return { points: [{ id: 'a', score: 2.5 }, { id: 'b', score: 1.0 }] };
    },
  };

  const { map, reScored, skipped } = await bm25Rescore(client, 'coll', ['a', 'b'], 'q');

  assert.strictEqual(skipped, false);
  assert.strictEqual(reScored, 2);
  // raw max = 2.5 → normalized bounded [0,1]
  assert.strictEqual(map.get('a'), 1);
  assert.strictEqual(map.get('b'), 0.4);
  for (const [, v] of map) assert.ok(v >= 0 && v <= 1);
});

test('bm25Rescore: stub throws → empty map + skipped + logger called, never throws', async () => {
  let loggerEvents = [];
  const client = {
    async query() { throw new Error('full-text index missing on "content"'); },
  };

  // must NOT throw
  const result = await bm25Rescore(client, 'coll', ['a'], 'q', { logger: (e) => loggerEvents.push(e) });

  assert.strictEqual(result.map.size, 0);
  assert.strictEqual(result.reScored, 0);
  assert.strictEqual(result.skipped, true);
  assert.ok(result.reason && result.reason.includes('full-text index missing'));
  assert.strictEqual(loggerEvents.length, 1);
  assert.strictEqual(loggerEvents[0].kind, 'skipped');
});

test('bm25Rescore: empty candidates / empty query text → empty map, not a failure', async () => {
  let called = false;
  const client = { async query() { called = true; return { points: [] }; } };

  const empty = await bm25Rescore(client, 'coll', [], 'q');
  assert.strictEqual(empty.map.size, 0);
  assert.strictEqual(empty.skipped, false);
  assert.strictEqual(called, false);

  const noText = await bm25Rescore(client, 'coll', ['a'], '');
  assert.strictEqual(noText.map.size, 0);
  assert.strictEqual(noText.skipped, false);
});

// ── Composite monotonic-additive contract ──────────────────────────────────

// Recency is the only Date.now()-dependent term in calculateCompositeScore, and three
// synchronous calls see different Date.now() values, so a strictEqual on the composite is
// nondeterministic (last-bit drift flips the assertion run-to-run — the flake that hit
// `npm test`). Pin the fixture timestamp one hour in the FUTURE: ageMs clamps to 0 in the
// module, so recency is exactly 1 and the composite depends only on the bm25 term, which is
// what these contracts assert. Semantics of the bm25 equality are unchanged.
const fixedTs = Date.now();
const baseArgs = { similarity: 0.8, timestamp: fixedTs + 3600000, importance: 5, reusable: true, projectId: 'p', callerProjectId: 'p' };

test('calculateCompositeScore: bm25 absent/0 → identical to pre-bump composite', () => {
  const without = calculateCompositeScore(baseArgs);
  const zero = calculateCompositeScore({ ...baseArgs, bm25: 0 });
  const undef = calculateCompositeScore({ ...baseArgs, bm25: undefined });
  assert.strictEqual(zero, without);
  assert.strictEqual(undef, without);
});

test('calculateCompositeScore: high bm25 → composite >= composite without bm25 (never subtracts)', () => {
  const without = calculateCompositeScore(baseArgs);
  const withBm25 = calculateCompositeScore({ ...baseArgs, bm25: 0.7 });
  assert.ok(withBm25 >= without);
  assert.ok(withBm25 <= 1); // still clamped to [0,1]
  // bounded additive: bm25 contributes exactly +0.10*0.7 when there is room
  assert.ok(withBm25 - without <= 0.10);
});

test('calculateCompositeScore: bm25 out-of-range clamped, never negative contribution', () => {
  const without = calculateCompositeScore(baseArgs);
  const neg = calculateCompositeScore({ ...baseArgs, bm25: -5 });
  assert.strictEqual(neg, without); // negative clamped to 0 → identical
  const high = calculateCompositeScore({ ...baseArgs, bm25: 5 });
  assert.ok(high >= without && high <= 1);
});
