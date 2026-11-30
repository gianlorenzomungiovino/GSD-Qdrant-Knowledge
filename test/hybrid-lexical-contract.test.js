'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { bm25LexicalSearch } = require('../src/bm25-rescore');
const { isLexicalIntent } = require('../src/intent-detector');

// ── Offline contract tests: no Qdrant server, no .gsd/ dependency ──────────

// ── Morphological intent (NO hardcoded vocabulary) ─────────────────────────
test('isLexicalIntent: identifier-dominant queries → true', () => {
  assert.strictEqual(isLexicalIntent('QDRANT_TURBO_BITS turboBits bits8 quantization'), true);
  assert.strictEqual(isLexicalIntent('HasIdCondition ExtendedPointId has_id candidateIds'), true);
  assert.strictEqual(isLexicalIntent('has_id filter must clause'), false);   // mixed natural-language: not identifier-dominant
  assert.strictEqual(isLexicalIntent('client.queryGroups groupConfig'), true);      // camel + dotted
});

test('isLexicalIntent: semantic natural-language queries → false', () => {
  assert.strictEqual(isLexicalIntent('come funziona l auth middleware'), false);
  assert.strictEqual(isLexicalIntent('best practices for error handling'), false);
  assert.strictEqual(isLexicalIntent('where is the quantization demo runner'), false);
  assert.strictEqual(isLexicalIntent(''), false);
});

test('isLexicalIntent: quoted identifier is rescued by punctuation strip', () => {
  assert.strictEqual(isLexicalIntent('"QDRANT_TURBO_BITS" turboBits'), true);
});

// ── Autonomous lexical query shape: NO has_id filter ───────────────────────
test('bm25LexicalSearch: stub runs text query WITHOUT has_id → bounded normalized map', async () => {
  const client = {
    async query(collection, args) {
      assert.strictEqual(collection, 'coll');
      assert.deepStrictEqual(args.query, { text: 'QDRANT_TURBO_BITS' });
      assert.strictEqual(args.using, 'content');
      // Union contract: must NOT carry a has_id filter (that would re-score only dense).
      assert.ok(!args.filter, 'lexical union must not filter by has_id');
      assert.strictEqual(args.limit, 3);
      assert.strictEqual(args.with_payload, true);
      return { points: [{ id: 'x', score: 15.0, payload: { source: 'src/bm25-rescore.js' } }, { id: 'y', score: 3.0, payload: { source: 'doc.md' } }] };
    },
  };
  const { points, map, skipped } = await bm25LexicalSearch(client, 'coll', 'QDRANT_TURBO_BITS', 3);
  assert.strictEqual(skipped, false);
  assert.strictEqual(map.get('x'), 1);
  assert.strictEqual(map.get('y'), 0.2);
  assert.strictEqual(points[0].payload.source, 'src/bm25-rescore.js');
});

test('bm25LexicalSearch: stub throws → empty + skipped + logger, never throws', async () => {
  let ev = [];
  const client = { async query() { throw new Error('full-text index missing on "content"'); } };
  const out = await bm25LexicalSearch(client, 'coll', 'has_id', 3, { logger: (e) => ev.push(e) });
  assert.strictEqual(out.skipped, true);
  assert.strictEqual(out.points.length, 0);
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].kind, 'lexical-skipped');
});

test('bm25LexicalSearch: empty query text → empty map, not a failure', async () => {
  const client = { async query() { throw new Error('should not be called'); } };
  const out = await bm25LexicalSearch(client, 'coll', '', 3);
  assert.strictEqual(out.skipped, false);
  assert.strictEqual(out.points.length, 0);
});

// ── Union merge semantics (dedup + map carry) ──────────────────────────────
test('union merge: lexical-only ids enter pool; dense ids deduped; bm25Map carries both', async () => {
  const client = {
    async query() {
      return { points: [{ id: 'denseA', score: 10, payload: { s: 1 } }, { id: 'lexOnly', score: 8, payload: { s: 2 } }] };
    },
  };
  const lex = await bm25LexicalSearch(client, 'coll', 'has_id has_id', 3);
  const rankedHits = [{ id: 'denseA', payload: { s: 1 }, score: 0.9 }];
  const denseIds = new Set(rankedHits.map((h) => h.id));
  const bm25Map = new Map([['denseA', 0.8]]);
  let added = 0;
  for (const lp of lex.points) {
    if (!denseIds.has(lp.id)) { rankedHits.push({ id: lp.id, payload: lp.payload, score: lp.norm }); added += 1; }
    // Only carry BM25 for NEW ids — never clobber the dense re-score contribution.
    if (!bm25Map.has(lp.id)) bm25Map.set(lp.id, lp.norm);
  }
  assert.strictEqual(added, 1);
  assert.strictEqual(rankedHits.length, 2);
  assert.strictEqual(rankedHits.find((h) => h.id === 'lexOnly').score, 8 / 10); // normalized to max raw 10 → 0.8
  assert.strictEqual(bm25Map.get('lexOnly'), 0.8);
  assert.strictEqual(bm25Map.get('denseA'), 0.8);
});
