'use strict';

/*
 * M001-S01 fixture contract proof for src/chunk-expander.js.
 *
 * Why this exists: the chunk-adjacency mechanism (grow a search hit to its
 * neighbors plus the file head/tail via ONE batched client.retrieve) must be
 * proven against the REAL @qdrant/js-client-rest v1.19 client and a live Qdrant
 * server before either entry point (CLI runContext / MCP auto_retrieve) is
 * wired. Decision D007 rejects mock-only proofs, so every retrieval here is a
 * real network call against a disposable collection.
 *
 * Run: node --test test/chunk-adjacency-contract.test.js
 * Requires a live Qdrant server: process.env.QDRANT_URL, default http://localhost:6333.
 * If the server is unreachable the tests HARD-FAIL with a clear message — never
 * silently skip.
 *
 * R009: fixtures own their collection `gsd_test_s01_adjacency` (explicit name in
 * code, never read from .mcp.json), index only synthetic chunk points with dummy
 * 4-dim vectors (adjacency proof needs no embeddings), and delete the collection
 * at the end of every test.
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { QdrantClient } = require('@qdrant/js-client-rest');

const mod = require('../src/chunk-expander.js');

// ---------------------------------------------------------------------------
// Independent literal copy of the point-id rule (drift guard, decision D011).
// Copied verbatim from src/gsd-qdrant-template.js:1273-1274 (the indexer's
// makeChunkPointId). This copy must stay byte-identical in arithmetic to the
// module's rule; test 'rule-copy-drift-guard' asserts exactly that. Fixture
// point ids come from THIS copy, while the module computes its own — the wire
// round-trip then proves both sides agree end to end.
// ---------------------------------------------------------------------------
function fixtureChunkPointId(parentFileId, chunkIndex) {
  const hash = crypto.createHash('md5').update(`${parentFileId}\x01${chunkIndex}`).digest('hex');
  return parseInt(hash.substring(0, 8), 16);
}

const COLLECTION = 'gsd_test_s01_adjacency';
const VECTOR_SIZE = 4;
const DEFAULT_URL = 'http://localhost:6333';

// Synthetic fixture files. parentId values are plain integers — readChunkCoords
// in the module demands Number.isInteger, so the fixture must provide them.
const PARENT_A = 1_000_001; // 20 chunks × 20 lines
const TOTAL_A = 20;
const LINES_PER_CHUNK = 20;
const PARENT_B = 2_000_002; // 5 chunks × 20 lines (clamping case)
const TOTAL_B = 5;

/**
 * Deterministic synthetic chunk content. Byte-equality assertions compare the
 * retrieved payload.content against strings rebuilt here, so content survives
 * the Qdrant JSON round-trip unchanged.
 */
function chunkContent(parentId, chunkIndex, lineCount) {
  const lines = [];
  for (let ln = 1; ln <= lineCount; ln += 1) {
    lines.push(`chunk ${chunkIndex} | line ${ln} | token ${parentId % 97}.${'x'.repeat(ln % 7 + 1)}`);
  }
  return lines.join('\n');
}

/**
 * Payload for one synthetic chunk point — exactly the fields the indexer stores
 * (parentId / _parent_file / source / chunkIndex / totalChunks / content /
 * startLine / endLine), nothing more.
 */
function chunkPayload(parentId, chunkIndex, totalChunks) {
  return {
    parentId,
    _parent_file: parentId === PARENT_A ? 'fixtures/alpha-20.txt' : 'fixtures/beta-5.txt',
    source: parentId === PARENT_A ? 'fixtures/alpha-20.txt' : 'fixtures/beta-5.txt',
    chunkIndex,
    totalChunks,
    content: chunkContent(parentId, chunkIndex, LINES_PER_CHUNK),
    startLine: chunkIndex * LINES_PER_CHUNK + 1,
    endLine: (chunkIndex + 1) * LINES_PER_CHUNK,
  };
}

function buildPoints(parentId, totalChunks) {
  const points = [];
  for (let i = 0; i < totalChunks; i += 1) {
    points.push({
      id: fixtureChunkPointId(parentId, i),
      // dummy vectors: adjacency proof needs no embeddings, only a valid non-zero vector
      vector: [(i % VECTOR_SIZE) + 1, ((i + 1) % VECTOR_SIZE) + 1, 1, 2],
      payload: chunkPayload(parentId, i, totalChunks),
    });
  }
  return points;
}

const POINTS_A = buildPoints(PARENT_A, TOTAL_A);
const POINTS_B = buildPoints(PARENT_B, TOTAL_B);

/**
 * Build the expected adjacency index set for a hit — the fixture's own
 * independent computation, asserted against what the module actually requested
 * on the wire. Same clamping/union rule as the plan:
 * {idx-radius..idx+radius} ∪ {0, totalChunks-1}, within [0, totalChunks-1], minus the hit.
 */
function expectedIndices(hitIndex, totalChunks, radius = 3) {
  const set = new Set();
  for (let i = hitIndex - radius; i <= hitIndex + radius; i += 1) {
    if (i >= 0 && i < totalChunks && i !== hitIndex) set.add(i);
  }
  if (hitIndex !== 0) set.add(0);
  if (hitIndex !== totalChunks - 1) set.add(totalChunks - 1);
  return [...set].sort((a, b) => a - b);
}

function hitRecord(parentId, index, totalChunks) {
  return { id: fixtureChunkPointId(parentId, index), score: 0.9, payload: chunkPayload(parentId, index, totalChunks) };
}

/**
 * Counting Proxy over the real client: counts retrieve calls and captures their
 * arguments so the tests can assert "exactly ONE batched retrieve" and the
 * requested id set, without changing client behavior.
 */
function countingProxy(client, counter) {
  return new Proxy(client, {
    get: (target, key) => {
      if (!(key in target)) return Reflect.get(target, key);
      if (key === 'retrieve') {
        return (collection, params) => {
          counter.calls += 1;
          counter.lastCollection = collection;
          counter.lastIds = [...params.ids];
          return target.retrieve(collection, params);
        };
      }
      return target[key].bind(target);
    },
  });
}

/**
 * One fresh fixture state per test: hard-fail if the server is unreachable
 * (clear message, never a silent skip), clean any leftover collection from an
 * interrupted prior run, recreate, index both synthetic files.
 */
async function freshFixtureClient() {
  const url = process.env.QDRANT_URL || DEFAULT_URL;
  const client = new QdrantClient({ url });
  try {
    await client.getCollections(); // reachability probe: real API call, fails on connection loss (v1.19 method name per installed d.ts)
  } catch (err) {
    throw new Error(
      `Qdrant server unreachable at ${url} — the fixture contract proof requires a live server. ` +
      'Start it (e.g. localhost:6333) or set QDRANT_URL. Probe error: ' +
      (err && err.message ? String(err.message) : String(err)),
    );
  }
  try {
    await client.deleteCollection(COLLECTION); // tolerate leftovers from a crashed prior run
  } catch (err) { /* no-op: deleting a non-existent collection is not an error path for fixtures */ }
  await client.createCollection(COLLECTION, { vectors: { size: VECTOR_SIZE, distance: 'Cosine' } });
  await client.upsert(COLLECTION, { points: [...POINTS_A, ...POINTS_B] }); // v1.19 requires { points: [...] } (bare array → "Invalid PointInsertOperations format")
  return client;
}

// ---------------------------------------------------------------------------
// Test 0 (drift guard, D011): the fixture's independent literal rule copy and
// the module's makeChunkPointId must return identical ids — asserted BEFORE any
// retrieval happens (pure local computation, no network).
// ---------------------------------------------------------------------------
nodeTest.test('rule-copy-drift-guard: fixture literal rule === module makeChunkPointId before any retrieval', (t) => {
  const indices = [0, 1, 2, 3, 4, 7, 8, 9, 10, 11, 12, 13, 18, 19];
  for (const [parentId, total] of [[PARENT_A, TOTAL_A], [PARENT_B, TOTAL_B]]) {
    for (const i of indices) {
      if (i < total) {
        const fixtureId = fixtureChunkPointId(parentId, i);
        const moduleId = mod.makeChunkPointId(parentId, i);
        assert.strictEqual(fixtureId, moduleId, `drift guard: id mismatch for (${parentId}, ${i}) — rule copies diverged`);
        assert.strictEqual(Number.isInteger(fixtureId), true);
        assert.strictEqual(fixtureId >= 0 && fixtureId <= 0xFFFFFFFF, true);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Test 1: 20-chunk file, hit at chunk 10 → exactly ONE retrieve call, the
// computed 8-id request set, 6 byte-equal adjacency records + head (first 10
// lines of chunk 0) + tail (last 10 lines of chunk 19), original hit preserved.
// ---------------------------------------------------------------------------
nodeTest.test('full-expansion: 20-chunk file hit at chunk 10, one batched retrieve', async (t) => {
  const client = await freshFixtureClient();
  try {
    const counter = { calls: 0, lastIds: [] };
    const events = [];
    const hit = hitRecord(PARENT_A, 10, TOTAL_A);
    const expanded = await mod.expandChunks([hit], {
      client: countingProxy(client, counter),
      collection: COLLECTION,
      logger: (event) => events.push(event),
    });

    // exactly one retrieve call, against the fixture collection
    assert.strictEqual(counter.calls, 1, 'expansion must cost exactly ONE retrieve call per query');
    assert.strictEqual(counter.lastCollection, COLLECTION);

    // requested ids === the fixture-computed set {7,8,9,11,12,13,0,19}
    const expectedIdx = expectedIndices(10, TOTAL_A, 3);
    assert.deepStrictEqual(expectedIdx, [7, 8, 9, 11, 12, 13, 0, 19].sort((a, b) => a - b), 'fixture expected-index check');
    const expectedIds = expectedIdx.map((i) => fixtureChunkPointId(PARENT_A, i)).sort((a, b) => a - b);
    assert.deepStrictEqual([...counter.lastIds].sort((a, b) => a - b), expectedIds,
      'module-requested ids must equal the independently computed set (wire-level rule agreement)');

    // shape of the expansion result
    assert.strictEqual(expanded.length, 9, '1 hit + 6 adjacency + head + tail');
    assert.strictEqual(expanded[0], hit, 'original hit record preserved (same object, unmodified)');

    const adjacency = expanded.filter((r) => r !== hit && r.payload.role === 'adjacency');
    assert.strictEqual(adjacency.length, 6, 'exactly 6 adjacency records for chunks 7,8,9,11,12,13');
    assert.deepStrictEqual(adjacency.map((r) => r.payload.chunkIndex).sort((a, b) => a - b), [7, 8, 9, 11, 12, 13]);
    for (const rec of adjacency) {
      const expectedContent = chunkContent(PARENT_A, rec.payload.chunkIndex, LINES_PER_CHUNK);
      assert.strictEqual(rec.payload.content, expectedContent, `adjacency content byte-equal for chunk ${rec.payload.chunkIndex}`);
      assert.strictEqual(rec.payload._gsd_adjacency, true);
      assert.strictEqual(rec.payload.refIndex, 10);
      assert.strictEqual(rec.payload.distanceFromHit, rec.payload.chunkIndex - 10);
      assert.strictEqual(rec.score, null, 'adjacency records mirror the hit shape with score: null');
    }

    const heads = expanded.filter((r) => r !== hit && r.payload.role === 'head');
    assert.strictEqual(heads.length, 1, 'exactly one head record');
    const headContent = chunkContent(PARENT_A, 0, LINES_PER_CHUNK).split('\n').slice(0, 10).join('\n');
    assert.strictEqual(heads[0].payload.content, headContent, 'head = first 10 lines of chunk 0 content');
    assert.strictEqual(heads[0].payload.refIndex, 10);
    assert.strictEqual(heads[0].payload.distanceFromHit, -10);
    assert.strictEqual(heads[0].score, null);

    const tails = expanded.filter((r) => r !== hit && r.payload.role === 'tail');
    assert.strictEqual(tails.length, 1, 'exactly one tail record');
    const tailContent = chunkContent(PARENT_A, 19, LINES_PER_CHUNK).split('\n').slice(-10).join('\n');
    assert.strictEqual(tails[0].payload.content, tailContent, 'tail = last 10 lines of chunk 19 content');
    assert.strictEqual(tails[0].payload.refIndex, 10);
    assert.strictEqual(tails[0].payload.distanceFromHit, 9);
    assert.strictEqual(tails[0].score, null);

    // full expansion emits no observability events
    assert.strictEqual(events.length, 0, 'a complete expansion must not log anything');
  } finally {
    await client.deleteCollection(COLLECTION);
  }
});

// ---------------------------------------------------------------------------
// Test 2: same fixture collection, 5-chunk synthetic file (parent B), hit at
// chunk 1 → clamped request set {0,2,3,4}, fewer records, zero errors, no throw.
// ---------------------------------------------------------------------------
nodeTest.test('clamped-expansion: 5-chunk file hit at chunk 1 degrades to a clamped set', async (t) => {
  const client = await freshFixtureClient();
  try {
    const counter = { calls: 0, lastIds: [] };
    const events = [];
    const hit = hitRecord(PARENT_B, 1, TOTAL_B);
    const expanded = await mod.expandChunks([hit], {
      client: countingProxy(client, counter),
      collection: COLLECTION,
      logger: (event) => events.push(event),
    });

    assert.strictEqual(counter.calls, 1, 'still exactly ONE retrieve call for the clamped case');
    const expectedIdx = expectedIndices(1, TOTAL_B, 3); // {0,2,3,4}: window clamped, head already inside
    assert.deepStrictEqual(expectedIdx, [0, 2, 3, 4], 'clamped expected index set for a 5-chunk hit at index 1');
    const expectedIds = expectedIdx.map((i) => fixtureChunkPointId(PARENT_B, i)).sort((a, b) => a - b);
    assert.deepStrictEqual([...counter.lastIds].sort((a, b) => a - b), expectedIds);

    // 1 hit + 2 adjacency (chunks 2,3) + head (chunk 0) + tail (chunk 4)
    assert.strictEqual(expanded.length, 5, 'fewer records than the full case, no errors');
    assert.strictEqual(expanded[0], hit, 'hit preserved unchanged');
    const adjacency = expanded.filter((r) => r !== hit && r.payload.role === 'adjacency');
    assert.strictEqual(adjacency.length, 2);
    assert.deepStrictEqual(adjacency.map((r) => r.payload.chunkIndex).sort((a, b) => a - b), [2, 3]);
    for (const rec of adjacency) {
      assert.strictEqual(rec.payload.content, chunkContent(PARENT_B, rec.payload.chunkIndex, LINES_PER_CHUNK));
    }
    const headContent = chunkContent(PARENT_B, 0, LINES_PER_CHUNK).split('\n').slice(0, 10).join('\n');
    const tailContent = chunkContent(PARENT_B, 4, LINES_PER_CHUNK).split('\n').slice(-10).join('\n');
    const heads = expanded.filter((r) => r !== hit && r.payload.role === 'head');
    const tails = expanded.filter((r) => r !== hit && r.payload.role === 'tail');
    assert.strictEqual(heads.length, 1);
    assert.strictEqual(heads[0].payload.content, headContent);
    assert.strictEqual(tails.length, 1);
    assert.strictEqual(tails[0].payload.content, tailContent);

    // every expected point exists → no partial event, zero errors
    assert.strictEqual(events.length, 0, 'clamped-but-complete expansion must not log');
  } finally {
    await client.deleteCollection(COLLECTION);
  }
});

// ---------------------------------------------------------------------------
// Test 3: deleted points (chunks 8 and 12 removed before expanding the
// chunk-10 hit) → fewer records, an 'expansion: partial' event via the logger
// callback, and NO throw.
// ---------------------------------------------------------------------------
nodeTest.test('missing-points: deleted chunks 8 and 12 yield fewer records + partial event', async (t) => {
  const client = await freshFixtureClient();
  try {
    const missingIdx = [8, 12];
    const missingIds = missingIdx.map((i) => fixtureChunkPointId(PARENT_A, i));
    await client.delete(COLLECTION, { points: missingIds }); // delete by point id: v1.19 client.delete; deleteVectors expects a vector selector, not bare ids // installed client method name confirmed in d.ts

    const counter = { calls: 0, lastIds: [] };
    const events = [];
    const hit = hitRecord(PARENT_A, 10, TOTAL_A);
    const expanded = await mod.expandChunks([hit], {
      client: countingProxy(client, counter),
      collection: COLLECTION,
      logger: (event) => events.push(event),
    });

    assert.strictEqual(counter.calls, 1);
    // the request set is unchanged by the deletions; only the returned records shrink
    const expectedIdx = expectedIndices(10, TOTAL_A, 3);
    const expectedIds = expectedIdx.map((i) => fixtureChunkPointId(PARENT_A, i)).sort((a, b) => a - b);
    assert.deepStrictEqual([...counter.lastIds].sort((a, b) => a - b), expectedIds);

    // 1 hit + 4 adjacency (7,9,11,13) + head + tail = 7 instead of 9
    assert.strictEqual(expanded.length, 7, 'two expected records missing: fewer records, no throw');
    const adjacency = expanded.filter((r) => r !== hit && r.payload.role === 'adjacency');
    assert.deepStrictEqual(adjacency.map((r) => r.payload.chunkIndex).sort((a, b) => a - b), [7, 9, 11, 13]);
    for (const rec of adjacency) {
      assert.strictEqual(rec.payload.content, chunkContent(PARENT_A, rec.payload.chunkIndex, LINES_PER_CHUNK));
    }

    const partials = events.filter((e) => e.event === 'expansion: partial');
    assert.ok(partials.length >= 1, 'deleted points must surface an expansion: partial event');
    const partial = partials[0];
    assert.deepStrictEqual([...partial.missingIds].sort((a, b) => a - b), [...missingIds].sort((a, b) => a - b));
    assert.strictEqual(partial.requested, 8);
    assert.strictEqual(partial.returned, 6);
  } finally {
    await client.deleteCollection(COLLECTION);
  }
});

// ---------------------------------------------------------------------------
// Test 4 (negative): a results array whose entry carries no chunk payload (a
// file-level hit) passes through untouched and unexpanded — ZERO fetches, no
// events, no throw.
// ---------------------------------------------------------------------------
nodeTest.test('negative: non-chunk results pass through untouched, no fetch at all', async (t) => {
  // no Qdrant server is involved: a plain probe client proves the module asked it for nothing
  const probe = { calls: 0, retrieve: (collection, params) => { probe.calls += 1; return []; } };
  const events = [];
  const notAChunk = { id: 424242, score: 0.7, payload: { source: 'some-file.md', _parent_file: 'some-file.md' } };
  const expanded = await mod.expandChunks([notAChunk], { client: probe, collection: COLLECTION, logger: (e) => events.push(e) });

  assert.strictEqual(probe.calls, 0, 'non-chunk results must not trigger a retrieve call');
  assert.strictEqual(events.length, 0, 'nothing expandable: no partial/failed events');
  assert.strictEqual(expanded.length, 1);
  assert.deepStrictEqual(expanded[0], notAChunk, 'entry passes through byte-identical');
});

// ---------------------------------------------------------------------------
// Test 5 (negative): a rejected client (retrieve throws) → the module returns
// the input results UNCHANGED, logs 'expansion: failed' via the logger, and
// never throws out of expandChunks.
// ---------------------------------------------------------------------------
nodeTest.test('negative: rejected client degrades to input unchanged + expansion: failed event', async (t) => {
  const rejecting = {
    retrieve: (collection, params) => {
      throw new Error('fixture: client rejected the retrieve call');
    },
  };
  const events = [];
  const hit = hitRecord(PARENT_A, 10, TOTAL_A);
  const input = [hit];
  let expanded;
  try {
    expanded = await mod.expandChunks(input, { client: rejecting, collection: COLLECTION, logger: (e) => events.push(e) });
  } catch (err) {
    assert.fail(`expandChunks must never throw: got ${err.message}`);
  }

  assert.deepStrictEqual(expanded, input, 'input results returned unchanged on client failure');
  const failed = events.filter((e) => e.event === 'expansion: failed');
  assert.ok(failed.length >= 1, 'a rejected client must surface an expansion: failed event');
  assert.ok(String(failed[0].error).includes('rejected the retrieve call'), 'failure event names the client error');
  assert.strictEqual(failed[0].requested, 8);
});
