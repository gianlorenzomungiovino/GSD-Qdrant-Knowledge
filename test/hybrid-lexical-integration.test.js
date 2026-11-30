'use strict';

/*
 * M004-S05 proof (live): the hybrid BM25 UNION introduces identifier-bearing chunks that
 * the dense pool missed — bm25LexicalSearch runs a text query WITHOUT a has_id filter, so a
 * chunk NOT among the dense candidates still enters the retrieval pool. Runs against a LIVE
 * Qdrant server; hard-fails with a clear message when unreachable (never a silent skip).
 *
 * Run: node --test test/hybrid-lexical-integration.test.js
 * Requires a live Qdrant server: process.env.QDRANT_URL, default http://localhost:6333.
 * R009: owns the disposable collection `gsd_test_lex_union`, deleted in `finally`.
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const { QdrantClient } = require('@qdrant/js-client-rest');
const { bm25LexicalSearch } = require('../src/bm25-rescore.js');
const { isLexicalIntent } = require('../src/intent-detector.js');

const COLLECTION = 'gsd_test_lex_union';
const DEFAULT_URL = 'http://localhost:6333';
const VECTOR = 'bge-m3-1024';
const IDENTIFIER = 'QDRANT_TURBO_BITS_UNIONX9';
const ZERO = new Array(1024).fill(0.1);

async function probe() {
  const url = process.env.QDRANT_URL || DEFAULT_URL;
  const client = new QdrantClient({ url });
  try {
    await client.getCollections();
  } catch (err) {
    throw new Error(`Live Qdrant server unreachable at ${url}: ${err.message}`);
  }
  return client;
}

nodeTest('hybrid union: lexical query without has_id surfaces an identifier-bearing chunk', async () => {
  const client = await probe();
  try {
    await client.deleteCollection(COLLECTION);
    await client.createCollection(COLLECTION, { vectors: { [VECTOR]: { size: 1024, distance: 'Cosine' } }, wait: true });
    await client.createPayloadIndex(COLLECTION, {
      field_name: 'content',
      field_schema: { type: 'text', tokenizer: 'code', lowercase: true, scoring: { type: 'bm25' } },
      wait: true,
    });

    await client.upsert(COLLECTION, {
      points: [
        { id: 1, vector: { [VECTOR]: ZERO }, payload: { content: `config uses ${IDENTIFIER} = bits8 turbo quantization`, source: 'src/quant.js' } },
        { id: 2, vector: { [VECTOR]: ZERO }, payload: { content: 'nothing related to this chunk at all', source: 'doc.md' }, },
      ],
    });

    // The lexical intent gate fires on the identifier query (morphology, no keyword list).
    assert.strictEqual(isLexicalIntent(`${IDENTIFIER} turboBits bits8`), true);

    // Lexical-only fetch: lex1 is a BM25 hit, lex2 has no identifier.
    const lex = await bm25LexicalSearch(client, COLLECTION, `${IDENTIFIER} turboBits bits8`, 3);
    assert.strictEqual(lex.skipped, false);
    const ids = lex.points.map((p) => p.id);
    assert.ok(ids.includes(1), 'identifier-bearing chunk must enter the lexical pool');
    assert.ok(!ids.includes(2), 'non-identifier chunk must not surface');
    // Normalized bounded contribution: top hit norm == 1
    assert.strictEqual(lex.map.get(1), 1);
  } finally {
    await client.deleteCollection(COLLECTION).catch(() => {});
  }
});

nodeTest('hybrid union: lexical query DOES NOT carry a has_id filter (introduces, not re-scores)', async () => {
  const seen = [];
  const client = { async query(_c, args) { seen.push(args); return { points: [] }; } };
  await bm25LexicalSearch(client, 'c', 'has_id candidateIds', 3);
  assert.strictEqual(seen.length, 1);
  assert.ok(!seen[0].filter, 'union must run the text query with no has_id filter');
});
