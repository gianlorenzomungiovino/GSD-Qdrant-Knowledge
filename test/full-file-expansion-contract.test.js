'use strict';

/*
 * Contract proof for the 2.4.0 entry-point dials added on top of the
 * chunk-adjacency mechanism (M001 continuation):
 *   DIAL 1 fullFileContext — the entry points expand a hit to the WHOLE file
 *           (all chunks, full content, roles 'adjacency'); the ±3 window and
 *           head/tail slicing stay the module DEFAULT and must be unchanged.
 *   DIAL 2 _adjacency_priority — the flat adapter stamps how many found hits
 *           landed on each file; trimResultsByTokenBudget truncates the
 *           adjacency of LOWER-priority files first (subject-majority fill).
 *   DIAL 3 visible coverage — formatResultsForOutput surfaces `truncated`
 *           and a per-file coverage array (complete/partial, chunk indices).
 *
 * Pure-logic contract: a mock client stands in for the wire here — this test
 * proves the WINDOW/PRIORITY/COVERAGE RULES only. The WIRING against the real
 * @qdrant/js-client-rest retrieve surface stays proven by
 * test/chunk-adjacency-contract.test.js (D007: no mock-only proof of the wire).
 *
 * Run: node --test test/full-file-expansion-contract.test.js
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const mod = require('../src/chunk-expander.js');
const rr = require('../src/re-ranking.js');

const chunkId = (parent, index) => {
  const hash = crypto.createHash('md5').update(`${parent}\x01${index}`).digest('hex');
  return parseInt(hash.substring(0, 8), 16);
};

const FILL = (n) => 'x'.repeat(n);

function chunkPayload(parent, index, total, content) {
  return { parentId: parent, chunkIndex: index, totalChunks: total, content };
}

// Mock client: answers every request with the synthetic payloads for the ids
// asked for, and counts retrieve round-trips (ONE per expansion is the batch
// contract — this test must keep proving it).
function makeMockClient(resolver) {
  return {
    calls: 0,
    retrieve(collection, { ids }) {
      this.calls += 1;
      const points = ids
        .map((id) => resolver(id))
        .filter(Boolean)
        .map((payload) => ({ id: chunkId(payload.parentId, payload.chunkIndex), payload }));
      return Promise.resolve(points);
    },
  };
}

// ---------------------------------------------------------------------------
nodeTest.test('fullWindow window: every chunk except the hit, all role adjacency', (t) => {
  const reqs = mod.buildAdjacencyRequests(100, 2, 6, 5, Infinity, true); // fullWindow
  const got = reqs.map((r) => r.chunkIndex).sort((a, b) => a - b);
  assert.deepEqual(got, [0, 1, 3, 4, 5]);
  assert.ok(reqs.every((r) => r.role === 'adjacency'), 'full window never slices: no head/tail roles');

  // default window UNCHANGED: ±3 + forced head/tail with roles head/tail.
  const def = mod.buildAdjacencyRequests(100, 5, 9);
  const defIdx = def.map((r) => r.chunkIndex).sort((a, b) => a - b);
  assert.deepEqual(defIdx, [0, 2, 3, 4, 6, 7, 8]);
  assert.ok(def.some((r) => r.role === 'head') && def.some((r) => r.role === 'tail'));
});

nodeTest.test('fullFileContext expansion: whole file, full content, ONE retrieve', async (t) => {
  const total = 4;
  const resolver = (id) => {
    for (let i = 0; i < total; i += 1) {
      if (chunkId(100, i) === id) return chunkPayload(100, i, total, FILL(300) + i);
    }
    return null;
  };
  const client = makeMockClient(resolver);
  const hit = {
    id: chunkId(100, 2),
    score: 0.9,
    payload: chunkPayload(100, 2, total, FILL(300) + 2),
  };
  const out = await mod.expandChunks([hit], {
    client,
    collection: 'mock',
    fullFileContext: true,
  });
  assert.strictEqual(client.calls, 1, 'exactly one retrieve per expansion (batch contract)');
  const byIndex = {};
  for (const rec of out) byIndex[rec.payload.chunkIndex] = rec;
  for (let i = 0; i < total; i += 1) {
    assert.ok(byIndex[i], `chunk ${i} of ${total} presented`);
    assert.strictEqual(
      byIndex[i].payload.content.length,
      FILL(300).length + 1,
      'every chunk full — head/tail slicing must not apply in a full window',
    );
    if (i !== 2) assert.strictEqual(byIndex[i].payload.role, 'adjacency');
  }
  assert.ok(out.some((r) => r.payload._gsd_adjacency === true && r.payload.totalChunks === total));
});

nodeTest.test('default mode regression guard: ±3 window + head slicing still exact', async (t) => {
  // A head far outside the window must still arrive sliced to 10 lines.
  const total = 20;
  const resolver = (id) => {
    for (let i = 0; i < total; i += 1) {
      if (chunkId(101, i) === id) return chunkPayload(101, i, total, Array.from({ length: 30 }, (_, l) => `line-${l}`).join('\n'));
    }
    return null;
  };
  const client = makeMockClient(resolver);
  const hit = { id: chunkId(101, 10), score: 0.8, payload: chunkPayload(101, 10, total, 'hit-chunk-content') };
  const out = await mod.expandChunks([hit], { client, collection: 'mock' });
  const head = out.find((r) => r.payload?.role === 'head');
  assert.ok(head, 'head still produced in default mode');
  assert.strictEqual(head.payload.content.split('\n').length, 10, 'head still 10-line sliced');
});

nodeTest.test('flat adapter stamps _adjacency_priority = found hits per file', async (t) => {
  // file 200 has TWO found chunks (subject), file 201 has ONE.
  const flat = [
    { type: 'code', parentId: 200, chunkIndex: 1, totalChunks: 3, source: 'A.jsx', content: FILL(60) + 'a1', score: 0.9 },
    { type: 'code', parentId: 200, chunkIndex: 2, totalChunks: 3, source: 'A.jsx', content: FILL(60) + 'a2', score: 0.7 },
    { type: 'code', parentId: 201, chunkIndex: 0, totalChunks: 2, source: 'B.jsx', content: FILL(60) + 'b0', score: 0.6 },
  ];
  const resolver = (id) => {
    for (const parent of [200, 201]) {
      for (let i = 0; i < (parent === 200 ? 3 : 2); i += 1) {
        if (chunkId(parent, i) === id) return chunkPayload(parent, i, parent === 200 ? 3 : 2, FILL(600) + 'x');
      }
    }
    return null;
  };
  const client = makeMockClient(resolver);
  const out = await mod.expandFlatResults(flat, { client, collection: 'mock', fullFileContext: true });
  const adj = out.filter((r) => r._gsd_adjacency === true);
  assert.ok(adj.length > 0);
  const prio = (r) => r._adjacency_priority;
  assert.ok(adj.every((r) => Number.isInteger(prio(r))), 'every adjacency carries a priority');
  const aAdj = adj.filter((r) => r.parentId === 200);
  const bAdj = adj.filter((r) => r.parentId === 201);
  assert.ok(aAdj.every((r) => prio(r) === 2), 'subject file (2 found hits) → priority 2');
  assert.ok(bAdj.every((r) => prio(r) === 1), 'minority file (1 found hit) → priority 1');
  const outIds = new Set();
  for (const r of out) {
    if (r._gsd_adjacency !== true) continue;
    const key = `${r.parentId}|${r.chunkIndex}`;
    assert.ok(!outIds.has(key), 'no duplicate adjacency chunk in the presented list');
    outIds.add(key);
  }
});

nodeTest.test('arbiter truncates minority-file adjacency FIRST, subject interiors survive', (t) => {
  const long = FILL(600); // 150 estimated tokens each
  const results = [
    { type: 'code', parentId: 200, chunkIndex: 0, totalChunks: 3, source: 'A.jsx', content: 'found-a0', score: 0.9 },
    { type: 'code', parentId: 201, chunkIndex: 0, totalChunks: 2, source: 'B.jsx', content: 'found-b0', score: 0.6 },
    { type: 'code', parentId: 200, chunkIndex: 1, totalChunks: 3, source: 'A.jsx', content: long, score: null, _gsd_adjacency: true, role: 'adjacency', _adjacency_priority: 2 },
    { type: 'code', parentId: 200, chunkIndex: 2, totalChunks: 3, source: 'A.jsx', content: long, score: null, _gsd_adjacency: true, role: 'adjacency', _adjacency_priority: 2 },
    { type: 'code', parentId: 201, chunkIndex: 1, totalChunks: 2, source: 'B.jsx', content: long, score: null, _gsd_adjacency: true, role: 'adjacency', _adjacency_priority: 1 },
  ];
  // totals: 2 found ~2 tokens each + 3 adjacency 150 each ≈ 456 → 430 cuts ONE
  // (the minority adjacency) and stops immediately.
  rr.trimResultsByTokenBudget(results, { maxTokens: 430 });
  const cut = results.filter((r) => r._truncated === true);
  assert.strictEqual(cut.length, 1, 'exactly one record truncated at this budget');
  assert.strictEqual(cut[0]._adjacency_priority, 1, 'the MINORITY adjacency was cut, not the subject interior');
  assert.ok(results.filter((r) => r._adjacency_priority === 2).every((r) => r._truncated !== true), 'subject adjacency survives while minority is cut');
  const founds = results.filter((r) => r.score !== null);
  assert.ok(founds.every((r) => r._truncated !== true), 'found chunks still truncate last (D015 preserved)');
});

nodeTest.test('format surfaces per-file coverage; truncation only under a tight budget', (t) => {
  const long = FILL(600);
  const mk = () => ([
    { type: 'code', parentId: 300, chunkIndex: 0, totalChunks: 2, source: 'C.jsx', content: 'found-c0', score: 0.9 },
    { type: 'code', parentId: 300, chunkIndex: 1, totalChunks: 2, source: 'C.jsx', content: long, score: null, _gsd_adjacency: true, role: 'adjacency', _adjacency_priority: 1 },
    { type: 'code', parentId: 301, chunkIndex: 0, totalChunks: 1, source: 'D.jsx', content: 'whole-file-d', score: 0.5 },
  ]);
  const wide = mk();
  const { coverage } = rr.formatResultsForOutput(wide, { maxTokens: 700 });
  const cByName = {};
  for (const c of coverage) cByName[c.source] = c;
  assert.ok(Object.keys(cByName).length === 2);
  assert.strictEqual(cByName['C.jsx'].totalChunks, 2);
  assert.strictEqual(cByName['C.jsx'].complete, true, 'within budget both chunks presented whole → complete');
  assert.strictEqual(cByName['D.jsx'].complete, true, 'one-chunk file presented whole → complete');
  // no trim at this budget: nothing truncated, coverage counts full chunks
  assert.ok(wide.every((r) => r.truncated !== true));
  // tight budget forces the cut on the adjacency chunk: coverage must count it
  // sliced and format must expose truncated=true on the record itself.
  const cutSet = mk();
  const { coverage: covCut } = rr.formatResultsForOutput(cutSet, { maxTokens: 120 });
  const cutList = covCut.find((c) => c.source === 'C.jsx');
  assert.ok(cutList.slicedChunks >= 1 && cutList.complete === false, 'cut interior flagged partial');
  const cutRecord = cutSet.find((r) => r.totalChunks === 2 && r.chunkIndex === 1);
  assert.ok(cutRecord.truncated === true, 'cut interior is surfaced to the agent');
});
