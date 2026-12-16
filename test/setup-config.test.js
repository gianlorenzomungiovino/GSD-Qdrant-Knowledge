'use strict';

/*
 * M004-S01 proof: setup contract against a LIVE Qdrant 1.20 server.
 *
 * Why this exists: S01-T1 bumped @qdrant/js-client-rest to ^1.20.0 and switched the
 * default turbo bits to bits8 (no flag). S01-T2 adds ensureFullTextIndex() so a fresh
 * collection carries a BM25 full-text index on payload field 'content' (tokenizer
 * 'code') — the dependency S02 (server-side re-score) consumes. Both are config-level
 * guarantees that unit tests cannot fake: this test runs the REAL ensureCollection
 * against localhost:6333 on a disposable, EMPTY collection and asserts the config the
 * server actually stored — turbo bits8 + always_ram, and the content text index with
 * tokenizer 'code' + scoring bm25.
 *
 * Run: node --test test/setup-config.test.js
 * Requires a live Qdrant server: process.env.QDRANT_URL, default http://localhost:6333.
 * If the server is unreachable the proof HARD-FAILS with a clear message — never a skip.
 *
 * R009: the fixture owns its collection `gsd_test_s01_bits8_bm25` (explicit name, NEVER
 * read from .mcp.json) and deletes it in `finally`, even when a mid-flight assertion
 * fails. Assertions anchor on the READ config, never on a content needle.
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const { QdrantClient } = require('@qdrant/js-client-rest');

const { GSDKnowledgeSync } = require('../src/gsd-qdrant-template.js');

const COLLECTION = 'gsd_test_s01_bits8_bm25';
const DEFAULT_URL = 'http://localhost:6333';

function reachableUrl() {
  return process.env.QDRANT_URL || DEFAULT_URL;
}

// Same bounded-retry net guard as chunk-adjacency-integration.test.js: a Windows
// keep-alive blip retries only when a server probe proves the server is healthy.
async function withNetRetry(label, fn) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      const net = /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(String(err && err.message ? err.message : err));
      lastErr = err;
      if (!net || attempt === 2) break;
      const probe = new QdrantClient({ url: reachableUrl() });
      try {
        await probe.getCollections();
      } catch (probeErr) {
        throw new Error(`${label}: connection failed (${String(err && err.message)}) AND server probe also failed (${String(probeErr && probeErr.message)}) — the server is genuinely unreachable, hard-fail.`);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastErr;
}

// Locate the text-index schema for the payload field 'content' across the shapes the
// server may report. Qdrant 1.20 reports it under `payload_schema` (field -> {
// data_type, params }); older/alternate builds may surface `payload_index`. Tolerate
// both; never invent the field, read what the server actually stored.
function findContentTextSchema(info) {
  const candidates = [info.payload_schema, info.payload_index, info.config && info.config.params && info.config.params.text_index];
  for (const src of candidates) {
    if (!src) continue;
    const entry = src['content'];
    if (entry && typeof entry === 'object') {
      const params = entry.params || entry;
      if (params && (params.type === 'text' || entry.data_type === 'text')) return params;
    }
  }
  return null;
}

nodeTest.test('setup: fresh empty collection gets turbo bits8 + BM25 code index on content', async () => {
  const url = reachableUrl();
  const client = new QdrantClient({ url });

  // reachability probe: a real API call, hard-fail with a clear message (never a skip)
  try {
    await client.getCollections();
  } catch (err) {
    throw new Error(
      `Qdrant server unreachable at ${url} — the M004-S01 setup proof requires a live server ` +
      '(Qdrant 1.20). Start it (e.g. localhost:6333) or set QDRANT_URL. Probe error: ' +
      (err && err.message ? String(err.message) : String(err)),
    );
  }

  // clean any leftover from a crashed prior run, then start from an EMPTY collection
  try { await client.deleteCollection(COLLECTION); } catch (err) { /* not an error path */ }

  // R009: the fixture owns its collection — delete it in finally even when a
  // mid-flight assertion throws. Assertions anchor on the READ config, not a needle.
  try {
    // Capture setup observability: ensureCollection logs the BM25 index creation and
    // the bits8 compression label. S04/T1 moved these diagnostics from console.log
    // to console.error (stderr) — capture all three so the assertions anchor on
    // CONTENT, not channel. Restore even if an assertion throws.
    const captured = [];
    const originalLog = console.log;
    const originalWarn = console.warn;
    const originalError = console.error;
    try {
      const spy = (...args) => { captured.push(args.map((a) => String(a)).join(' ')); };
      console.log = spy;
      console.warn = spy;
      console.error = spy;
      const sync = new GSDKnowledgeSync({ COLLECTION_NAME: COLLECTION, QDRANT_URL: url });
      await sync.ensureCollection(COLLECTION);
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      console.error = originalError;
    }

    // Observability: fresh creation logs bits8 (4x) compression AND the BM25 index line.
    const joined = captured.join('\n');
    assert.ok(/TurboQuant enabled: bits8 \(4x/.test(joined), 'ensureCollection must log the bits8 compression label (4x) for the fresh collection');
    assert.ok(/full-text BM25 index on 'content' \(tokenizer=code\)/.test(joined), 'ensureCollection must log the full-text BM25 index creation line');

    // The READ config is the source of truth — assert what the server stored.
    const info = await withNetRetry(`getCollection on ${COLLECTION}`, () => client.getCollection(COLLECTION));

    const turbo = info.config && info.config.quantization_config && info.config.quantization_config.turbo;
    assert.ok(turbo, 'fresh collection must carry quantization_config.turbo');
    assert.strictEqual(turbo.bits, 'bits8', 'default turbo bits must be bits8 (no flag)');
    assert.strictEqual(turbo.always_ram, true, 'turbo always_ram must be true by default');

    const contentSchema = findContentTextSchema(info);
    assert.ok(contentSchema, `a text payload index on 'content' must exist; saw payload_schema=${JSON.stringify(info.payload_schema)}`);
    assert.strictEqual(contentSchema.tokenizer, 'code', "content index tokenizer must be 'code'");
    assert.strictEqual(contentSchema.lowercase, true, 'content index must keep lowercase:true');
    assert.ok(contentSchema.scoring && contentSchema.scoring.type === 'bm25', "content index scoring must be bm25 (server-side re-score dependency for S02)");
  } finally {
    try { await client.deleteCollection(COLLECTION); } catch (err) { /* cleanup best-effort on an unreachable server */ }
  }
});

nodeTest.test('cleanup: the disposable gsd_test_s01_bits8_bm25 collection does not remain', async () => {
  const url = reachableUrl();
  const client = new QdrantClient({ url });
  // The proof deleted its OWN collection in finally. Other live test files run
  // concurrently under `node --test`, so this guard scopes to THIS fixture's name only
  // — never the global gsd_test_* namespace, which those files own and may still hold.
  const collections = await withNetRetry('getCollections after cleanup', () => client.getCollections());
  const names = (collections.collections || []).map((c) => c.name || c.collection);
  assert.ok(!names.includes(COLLECTION), `the setup proof's collection ${COLLECTION} must be gone after the lifecycle`);
  assert.ok(names.every((n) => n !== COLLECTION), 'the owned collection must not remain')
});
