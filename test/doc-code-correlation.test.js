'use strict';

/*
 * M001-S03 proof for the Doc<->Code correlation at sync (R003/D005).
 *
 * Why this exists: buildChunkedCodePayload() (src/gsd-qdrant-template.js) now
 * populates relatedDocPaths/relatedDocIds from its docIndex parameter at sync.
 * This test proves, end to end:
 *   (unit)      a controlled docIndex produces populated relatedDocPaths/relatedDocIds
 *              in the chunk payload, with [] fallbacks and no throw on no-match;
 *   (wire)      the real CLI sync path stores those correlation fields on the
 *              points actually in the collection;
 *   (retrieval) src/related-docs.js findRelatedDocs() actually returns the
 *              related documentation for an indexed chunk hit (D007: no mock-only
 *              proofs — a real network round-trip against a live Qdrant server).
 *
 * Run: node --test test/doc-code-correlation.test.js
 * Requires a live Qdrant server: process.env.QDRANT_URL, default http://localhost:6333.
 * If the server is unreachable the integration tests HARD-FAIL with a clear message —
 * never silently skip.
 *
 * R009: fixtures own their collection `gsd_test_s03_correlation` (explicit name in
 * code, never read from .mcp.json), and every integration test deletes the
 * collection at the end.
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('path');
const childProcess = require('node:child_process');
const { QdrantClient } = require('@qdrant/js-client-rest');

const { GSDKnowledgeSync } = require('../src/gsd-qdrant-template.js');
const { findRelatedDocs } = require('../src/related-docs.js');

const COLLECTION = 'gsd_test_s03_correlation';
const DEFAULT_URL = 'http://localhost:6333';

// ---------------------------------------------------------------------------
// Shared fixture vocabulary — same identifiers for the unit docIndex and the
// integration project so both proofs speak about one correlation rule.
// ---------------------------------------------------------------------------
const CODE_REL = 'src/widget/counter-M987.js';
const GSD_ID = 'M987';

const CODE_CONTENT = [
  '// Fixture: auto_retrieve widget counter M987',
  '// Counts instantiated widgets for the M987 milestone.',
  'export const countWidgetsM987 = () => 1;',
  '',
].join('\n');

// Chunk record exactly as chunkFileContent()/splitCodeContent shapes it, for a
// sub-maxChars file: one declaration strategy, natural end boundary.
const CHUNK_DATA = {
  content: CODE_CONTENT,
  startLine: 1,
  endLine: 4,
  splitStrategy: 'declaration',
  endBoundary: 'declaration',
};

// DocIndex entries shaped EXACTLY as buildDocReferenceIndex produces them:
// { path, title, ids, keywords } (keywords lowercased, ids from extractGsdIds).
const DOC_SHARED_ID = {
  path: '.gsd/M987-CONTEXT.md',
  title: 'M987 Context Fixture',
  ids: [GSD_ID],
  keywords: ['.gsd/m987-context.md', GSD_ID.toLowerCase(), 'context', 'fixture'],
};
const DOC_KEYWORD_ONLY = {
  path: '.gsd/auto-retrieve-guide.md',
  title: 'Auto Retrieve Guide',
  ids: [],
  keywords: ['auto_retrieve', 'widget', 'counter'],
};
const DOC_UNRELATED = {
  path: '.gsd/unrelated-hold.md',
  title: 'Unrelated Hold',
  ids: [],
  keywords: ['zzqf', 'unrelated'],
};

function reachableUrl() {
  return process.env.QDRANT_URL || DEFAULT_URL;
}

/**
 * Connection-blip guard for the integration proof. Windows + a live local server
 * intermittently rejects one keep-alive socket (undici "fetch failed") even while
 * the server is healthy. A bounded retry (probe server between attempts) does NOT
 * weaken the hard-fail contract: if the server is genuinely down the probe fails
 * on every attempt and the final error message says so explicitly.
 */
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
        await probe.getCollections(); // probe healthy → retry the interrupted call
      } catch (probeErr) {
        throw new Error(`${label}: connection failed (${String(err.message)}) AND server probe also failed (${String(probeErr.message)}) — the server is genuinely unreachable, hard-fail.`);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Unit proof 1: controlled docIndex → populated relatedDocPaths/relatedDocIds.
// No server, no indexing: the constructor only builds a QdrantClient object.
// ---------------------------------------------------------------------------
nodeTest.test('unit: controlled docIndex populates relatedDocPaths/relatedDocIds in chunk payload', async (t) => {
  const sync = new GSDKnowledgeSync({ COLLECTION_NAME: COLLECTION });
  const docIndex = [DOC_SHARED_ID, DOC_KEYWORD_ONLY, DOC_UNRELATED];

  // Direct call to the correlation rule = drift guard. The payload must agree
  // with this independently computed docMatches (same call, same inputs).
  const docMatches = sync.findRelatedDocsForCode(CODE_REL, CODE_CONTENT, docIndex);

  const payload = await sync.buildChunkedCodePayload('/fixture/counter-M987.js', CODE_CONTENT, CODE_REL, docIndex, 0, 1, CHUNK_DATA);

  assert.strictEqual(typeof payload, 'object');
  assert.strictEqual(payload.type, 'code');
  assert.deepStrictEqual(payload.relatedDocPaths, docMatches.map((d) => d.path), 'payload relatedDocPaths must equal the direct-rule paths (drift guard)');
  assert.deepStrictEqual(payload.relatedDocIds, docMatches.flatMap((d) => d.ids || []), 'payload relatedDocIds must equal the direct-rule flat-mapped ids (drift guard)');

  // shared GSD id → correlated; keyword-only → correlated; unrelated → absent
  assert.ok(payload.relatedDocPaths.includes(DOC_SHARED_ID.path), 'doc sharing GSD id M987 must be correlated');
  assert.ok(payload.relatedDocPaths.includes(DOC_KEYWORD_ONLY.path), 'keyword-matching doc must be correlated');
  assert.ok(!payload.relatedDocPaths.includes(DOC_UNRELATED.path), 'unrelated doc must be absent');
  assert.ok(payload.relatedDocIds.includes(GSD_ID), 'relatedDocIds must carry the shared GSD id M987');
});

// ---------------------------------------------------------------------------
// Unit proof 2 (negative): empty docIndex → both fields [], no throw.
// ---------------------------------------------------------------------------
nodeTest.test('negative: empty docIndex yields empty correlation arrays and never throws', async (t) => {
  const sync = new GSDKnowledgeSync({ COLLECTION_NAME: COLLECTION });
  let payload;
  try {
    payload = await sync.buildChunkedCodePayload('/fixture/counter-M987.js', CODE_CONTENT, CODE_REL, [], 0, 1, CHUNK_DATA);
  } catch (err) {
    assert.fail(`buildChunkedCodePayload must not throw on empty docIndex: ${err.message}`);
  }
  assert.deepStrictEqual(payload.relatedDocPaths, [], 'empty docIndex → relatedDocPaths []');
  assert.deepStrictEqual(payload.relatedDocIds, [], 'empty docIndex → relatedDocIds []');
});

// ---------------------------------------------------------------------------
// Unit proof 3 (negative): non-matching docIndex → both fields [], no throw.
// ---------------------------------------------------------------------------
nodeTest.test('negative: non-matching docIndex yields empty correlation arrays and never throws', async (t) => {
  const sync = new GSDKnowledgeSync({ COLLECTION_NAME: COLLECTION });
  let payload;
  try {
    payload = await sync.buildChunkedCodePayload('/fixture/counter-M987.js', CODE_CONTENT, CODE_REL, [DOC_UNRELATED], 0, 1, CHUNK_DATA);
  } catch (err) {
    assert.fail(`buildChunkedCodePayload must not throw on a no-match docIndex: ${err.message}`);
  }
  assert.deepStrictEqual(payload.relatedDocPaths, [], 'no-match docIndex → relatedDocPaths []');
  assert.deepStrictEqual(payload.relatedDocIds, [], 'no-match docIndex → relatedDocIds []');
});

// ---------------------------------------------------------------------------
// Integration proof: real CLI sync of a temp fixture project into
// gsd_test_s03_correlation, then findRelatedDocs returns the related doc
// for the indexed code chunk. Cleanup deletes the collection and the temp dir.
//
// Note: the fixture doc filename must be whitelisted by walkGsd
// (CROSS_PROJECT_GSD_FILES): 'M987-CONTEXT.md' strips the leading M987- prefix
// to CONTEXT.md. A plain 'notes-M987.md' would NOT be indexed at all.
// ---------------------------------------------------------------------------
nodeTest.test('integration: CLI sync into live collection, related-docs finds the doc from the chunk', async (t) => {
  const url = reachableUrl();
  const client = new QdrantClient({ url });

  // reachability probe: real API call, hard-fail with a clear message (never a silent skip)
  try {
    await client.getCollections();
  } catch (err) {
    throw new Error(
      `Qdrant server unreachable at ${url} — the sync-correlation proof requires a live server. ` +
      'Start it (e.g. localhost:6333) or set QDRANT_URL. Probe error: ' +
      (err && err.message ? String(err.message) : String(err)),
    );
  }

  // clean any leftover from a crashed prior run
  try { await client.deleteCollection(COLLECTION); } catch (err) { /* not an error path */ }

  const tmp = fs.mkdtempSync(join(os.tmpdir(), 'gsd-s03-'));
  try {
    // fixture project: .gsd/M987-CONTEXT.md (whitelisted, contains the GSD ID +
    // title heading) and src/widget/counter-M987.js (<1400 chars → one chunk at
    // the default QDRANT_CHUNK_MAX 1500, has an export so isReusable passes,
    // comment mentioning 'auto_retrieve widget counter M987')
    fs.mkdirSync(join(tmp, '.gsd'), { recursive: true });
    fs.mkdirSync(join(tmp, 'src', 'widget'), { recursive: true });
    fs.writeFileSync(join(tmp, '.gsd', 'M987-CONTEXT.md'), [
      '# M987 Context Fixture',
      '',
      'GSD ID M987 — documentation fixture for the S03 doc-code correlation proof.',
      'Describes the widget counter concept and auto_retrieve behavior.',
      '',
    ].join('\n'));
    fs.writeFileSync(join(tmp, 'src', 'widget', 'counter-M987.js'), CODE_CONTENT);

    // real sync path: spawn the CLI (cwd = worktree, src/cli.js resolved from here;
    // --collection passed explicitly, never relying on COLLECTION_NAME from .mcp.json)
    const urlFlag = process.env.QDRANT_URL ? ` --qdrant-url "${process.env.QDRANT_URL}"` : '';
    const cmd = `node src/cli.js sync --project "${tmp}" --collection ${COLLECTION}${urlFlag}`;
    // Transport-blip retry: live suites run concurrently under `npm test`, so the embedding
    // pipeline saturates CPU and an upsert request can hit a Windows keep-alive blip
    // ('fetch failed' / Sync failed). That is a transport fault, not a fixture bug: retry the
    // sync a bounded number of times, probing the server between attempts and clearing the
    // partially-synced collection first so a retry never inherits half-written points. A
    // genuinely unreachable server (probe fails) or an exhausted retry hard-fails — never silent.
    let syncOutput = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        syncOutput = childProcess.execSync(cmd, { timeout: 300000 }).toString();
      } catch (err) {
        syncOutput = (err && err.output ? String(err.output) : '') || (err && err.message ? String(err.message) : '');
      }
      if (/Sync complete/i.test(syncOutput)) break;
      const transport = /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|Sync failed/i.test(syncOutput);
      if (!transport) {
        assert.fail(`CLI sync of the fixture project must exit 0: ${syncOutput}`);
      }
      const probe = new QdrantClient({ url });
      try {
        await probe.getCollections();
      } catch (probeErr) {
        assert.fail(`CLI sync failed (${syncOutput.slice(0, 200)}) AND server probe also failed (${String(probeErr && probeErr.message)}) — server genuinely unreachable, hard-fail.`);
      }
      try { await probe.deleteCollection(COLLECTION); } catch (err) { /* partial collection may already be gone */ }
      await new Promise((r) => setTimeout(r, 1500));
    }
    assert.ok(/Sync complete/i.test(syncOutput), 'CLI sync must print its success line');

    // the collection's existence and contents are proven by the scroll below
    // (no extra getCollection round-trip needed)

    // query the collection: limit 10, with_payload → the fixture code chunk is there
    const scrolled = await withNetRetry(`collection query on ${COLLECTION}`, () => client.scroll(COLLECTION, { limit: 10, with_payload: true }));
    const codeHit = scrolled.points.find((p) => p.payload && p.payload.type === 'code' && p.payload.source === CODE_REL);
    assert.ok(codeHit, `sync must have indexed a code chunk with source ${CODE_REL} into ${COLLECTION}`);

    // correlation fields survived the wire: stored on the actual stored point
    assert.ok(Array.isArray(codeHit.payload.relatedDocPaths), 'stored payload relatedDocPaths must be an array');
    assert.ok(codeHit.payload.relatedDocPaths.includes('.gsd/M987-CONTEXT.md'), 'stored chunk payload must carry the related doc path');
    assert.ok(codeHit.payload.relatedDocIds.includes(GSD_ID), 'stored chunk payload must carry the shared GSD id');

    // retrieval proof: findRelatedDocs over the live collection finds the doc
    const syncInstance = new GSDKnowledgeSync({ COLLECTION_NAME: COLLECTION, QDRANT_URL: url });
    // findRelatedDocs swallows connection errors internally (returns []) — retry while
    // the failure is a connection blip so the assertion below tests the REAL empty-group
    // case only when the server is verifiably healthy.
    const groups = await withNetRetry('findRelatedDocs group fetch', async () => {
      const g = await findRelatedDocs(syncInstance, COLLECTION, [codeHit.payload]);
      if (g.length === 0) {
        const probe = new QdrantClient({ url: reachableUrl() });
        await probe.getCollections(); // server healthy → an empty group is a real failure
      }
      return g;
    });
    assert.ok(groups.length >= 1, 'findRelatedDocs must return a non-empty group for the correlated chunk');
    assert.ok(groups.some((g) => g.docPaths.includes('.gsd/M987-CONTEXT.md')), 'group docPaths must include the fixture doc');
    assert.ok(groups.some((g) => g.ids.includes(GSD_ID)), 'group ids must include M987');
  } finally {
    try { await client.deleteCollection(COLLECTION); } catch (err) { /* cleanup is best-effort on an unreachable server */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
