'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

// Offline contract for the bounded sync (M005/S02-T1, D049). No Qdrant, no network:
// we drive the REAL GSDKnowledgeSync.prototype.syncToGsdMemory on a stub instance
// (pattern from test/lazy-sync-contract.test.js) whose walks / sync-state path /
// client are replaced, so only the bounding machinery is exercised:
//   (i)   files-per-sync cap → at most cap files embedded, deferred = N - cap,
//         lastSync NOT advanced, client.delete NOT called;
//   (ii)  second sync absorbs the deferred files (processed hashes skipped,
//         remaining embedded, lastSync advances, orphan cleanup runs);
//   (iii) embedBatch groups texts into batch-size slices and every upsert uses
//         the mandatory { points: [...] } shape (MEM012); vectors are identical
//         between batch-size 1 and batch-size N runs (R012);
//   (iv)  malformed cap/batch env → fallback to defaults (NaN guard).
// The temp project lives in os.tmpdir(); the repo .gsd path is NEVER touched
// (all walks and _syncStatePath are stubbed onto the temp dir).

const { GSDKnowledgeSync } = require('../src/gsd-qdrant-template.js');

// Silence the library's console progress noise during tests. Node 22.23.2's
// `node --test` isolated runner on Windows intermittently corrupts its IPC
// stream ("Unable to deserialize cloned data") when a child test emits
// console.log from async library code mid-run — silencing stdout keeps the
// runner channel clean. console.error stays available for the cap/deferral
// log assertions below.
const _realConsoleLog = console.log;
console.log = () => {};
process.on('exit', () => { console.log = _realConsoleLog; });

const BATCH_ENV = 'GSD_QDRANT_SYNC_BATCH_SIZE';
const CAP_ENV = 'GSD_QDRANT_SYNC_FILE_CAP';

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  return Promise.resolve(fn()).finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-bounded-'));
}

function writeCodeFile(dir, name, content) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

function uniqueCodeContent(tag) {
  return `// bounded-sync contract fixture ${tag}\n` +
    'const alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n' +
    `export const marker_${tag} = alpha + beta + gamma; // unique payload ${'x'.repeat(40)}${tag}\n`;
}

// Deterministic pseudo-pipeline: records every input; returns per-text rows so
// batch and single paths can be compared for vector identity (R012).
const DIM = 4;
function rowFor(t) {
  let h = 0;
  for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
  return [(h & 0xff) / 255, ((h >>> 8) & 0xff) / 255, ((h >>> 16) & 0xff) / 255, ((h >>> 24) & 0xff) / 255];
}
function makePipeline(calls) {
  return async (input) => {
    const isBatch = Array.isArray(input);
    const texts = isBatch ? input.slice() : [input];
    calls.push(texts);
    const rows = texts.map(rowFor);
    if (!isBatch) return { data: rows[0], dims: [1, DIM] };
    // Xenova feature-extraction batch output: Tensor data is FLAT, dims [N, dim].
    return { data: rows.flat(), dims: [texts.length, DIM] };
  };
}

function makeFake({ dir, codeFiles = [], docFiles = [], pipeline = null, orphanPoints = null, boundedSync = false }) {
  const fake = Object.create(GSDKnowledgeSync.prototype);
  // Bounded mode is OPT-IN (isolated sync child only): the default stub mirrors
  // the classic CLI path, which must keep the unbounded v2.4.0 behaviour.
  fake.boundedSync = boundedSync === true;
  fake.projectName = 'gsd-bounded-test';
  fake.collectionName = 'gsd_test_s02_contract';
  fake.vectorName = 'bge-m3-1024';
  fake.embeddingDimensions = DIM;
  fake.pipeline = pipeline;
  fake.orphanPoints = orphanPoints;
  fake.calls = { upserts: [], deletes: [], scrollFilters: [] };
  fake.client = {
    // Non-empty collection so syncToGsdMemory loads (not resets) sync state.
    count: async () => ({ count: 1 }),
    scroll: async (_coll, params) => {
      const must = (params && params.filter && params.filter.must) || [];
      fake.calls.scrollFilters.push(must.map((c) => c.key));
      // deleteOldChunks filters by _parent_file → no stale chunks in the stub.
      if (must.some((c) => c.key === '_parent_file')) return { points: [], next_page_offset: null };
      return { points: fake.orphanPoints ? fake.orphanPoints.slice() : [], next_page_offset: null };
    },
    upsert: async (_coll, params) => { fake.calls.upserts.push(params); },
    delete: async (_coll, params) => {
      fake.calls.deletes.push(params);
      if (fake.orphanPoints) fake.orphanPoints = []; // consumed
    },
  };
  // Route state and ALL walks into the temp project — never the repo .gsd.
  fake._syncStatePath = () => path.join(dir, '.gsd', '.qdrant-sync-state.json');
  fake.walkGsd = async () => [];
  fake.walkProjectDocs = async () => docFiles;
  fake.walkProjectCode = async () => codeFiles;
  fake.toProjectRelative = (f) => path.basename(f);
  return fake;
}

function readState(fake) {
  return JSON.parse(fs.readFileSync(fake._syncStatePath(), 'utf8'));
}

function captureConsoleError(fn) {
  const orig = console.error;
  let captured = '';
  console.error = (x) => { captured += String(x); };
  return fn().finally(() => { console.error = orig; }).then((result) => ({ result, captured }));
}

test('(i) cap reached: at most cap files embedded, deferred counted, lastSync NOT advanced, no delete', async () => {
  const dir = makeTempProject();
  const files = ['f0.js', 'f1.js', 'f2.js', 'f3.js', 'f4.js'].map((n) => writeCodeFile(dir, n, uniqueCodeContent(n)));
  const pipelineCalls = [];
  const fake = makeFake({ dir, codeFiles: files, pipeline: makePipeline(pipelineCalls) });
  try {
    await withEnv({ [CAP_ENV]: '3', [BATCH_ENV]: undefined }, async () => {
      const { result, captured } = await captureConsoleError(() => fake.syncToGsdMemory());
      assert.strictEqual(result.updated, 3, 'exactly cap files embedded');
      assert.strictEqual(result.deferred, 2, 'deferred = N - cap');
      assert.strictEqual(result.total, 5);
      assert.match(captured, /deferred 2 file\(s\)/, 'deferred count logged on stderr');
      assert.match(captured, /lastSync not advanced/);
    });
    const state = readState(fake);
    assert.strictEqual(state.lastSync, undefined, 'lastSync must NOT advance when files are deferred');
    const indexed = Object.keys(state).filter((k) => k.startsWith('indexed_'));
    assert.strictEqual(indexed.length, 3, 'hashes of processed files ARE persisted');
    assert.strictEqual(fake.calls.deletes.length, 0, 'client.delete must NOT be called on a partial sync');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(ii) second sync absorbs the deferred files, then advances lastSync and runs cleanup', async () => {
  const dir = makeTempProject();
  const files = ['f0.js', 'f1.js', 'f2.js', 'f3.js', 'f4.js'].map((n) => writeCodeFile(dir, n, uniqueCodeContent(n)));
  const pipelineCalls = [];
  const orphanId = GSDKnowledgeSync.prototype.makePointId('code', 'gone.js');
  const fake = makeFake({
    dir, codeFiles: files, pipeline: makePipeline(pipelineCalls),
    orphanPoints: [{ id: orphanId, payload: { project_id: 'gsd-bounded-test', source: 'gone.js', type: 'code' } }],
  });
  try {
    // Run 1: cap 3 → 2 deferred, cleanup skipped (no delete even with orphans around).
    await withEnv({ [CAP_ENV]: '3' }, async () => {
      const r1 = await fake.syncToGsdMemory();
      assert.strictEqual(r1.deferred, 2);
      assert.strictEqual(fake.calls.deletes.length, 0);
    });
    // Run 2: cap lifted → the 2 deferred files are absorbed; the 3 processed
    // hashes make them skip-by-hash; lastSync advances; orphan cleanup runs.
    await withEnv({ [CAP_ENV]: undefined }, async () => {
      const r2 = await fake.syncToGsdMemory();
      assert.strictEqual(r2.deferred, 0);
      assert.strictEqual(r2.updated, 2, 'only the deferred files are re-embedded');
      assert.strictEqual(fake.calls.deletes.length, 1, 'orphan cleanup delete runs once');
      assert.deepStrictEqual(fake.calls.deletes[0].points, [orphanId]);
    });
    const state = readState(fake);
    assert.ok(state.lastSync, 'lastSync advances when nothing is deferred');
    const indexed = Object.keys(state).filter((k) => k.startsWith('indexed_'));
    assert.strictEqual(indexed.length, 5, 'all five files now tracked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(iii) embedBatch slices into batch-size groups, upsert uses {points:[...]} shape, vectors identical to batch=1 (R012)', async () => {
  const dir = makeTempProject();
  // Large multi-chunk code file → several chunks to group.
  const lines = [];
  for (let i = 0; i < 400; i++) lines.push(`const value_${i} = ${i} * 2 + ${i % 7}; // chunk fixture line ${i} padding ${'p'.repeat(20)}`);
  const bigFile = writeCodeFile(dir, 'big.js', lines.join('\n') + '\n');
  // Separate temp dirs: sharing the sync-state file would make run B skip the
  // file by hash (already processed by run A).
  const dirB = makeTempProject();
  const bigFileB = writeCodeFile(dirB, 'big.js', lines.join('\n') + '\n');
  const callsA = [];
  const callsB = [];
  const fakeA = makeFake({ dir, codeFiles: [bigFile], pipeline: makePipeline(callsA) });
  const fakeB = makeFake({ dir: dirB, codeFiles: [bigFileB], pipeline: makePipeline(callsB) });
  try {
    await withEnv({ [BATCH_ENV]: '2', [CAP_ENV]: undefined }, async () => {
      const r = await fakeA.syncToGsdMemory();
      assert.strictEqual(r.updated, 1);
      assert.ok(fakeA.calls.upserts.length >= 2, 'multiple batch upserts expected');
      for (const params of fakeA.calls.upserts) {
        assert.ok(Array.isArray(params.points), 'upsert payload must be { points: [...] } (MEM012)');
        assert.ok(params.points.length >= 1 && params.points.length <= 2, 'each batch holds at most batch-size points');
        for (const pt of params.points) {
          assert.ok(Array.isArray(pt.vector['bge-m3-1024']), 'vector present under named vector');
          assert.strictEqual(pt.vector['bge-m3-1024'].length, DIM);
        }
      }
      // Every pipeline call carried an ARRAY of at most 2 texts.
      assert.ok(callsA.length >= 2);
      for (const texts of callsA) {
        assert.ok(texts.length >= 1 && texts.length <= 2, 'pipeline receives batch-size slices');
      }
    });
    await withEnv({ [BATCH_ENV]: '1', [CAP_ENV]: undefined }, async () => {
      await fakeB.syncToGsdMemory();
      for (const params of fakeB.calls.upserts) {
        assert.strictEqual(params.points.length, 1, 'batch-size 1 → one point per upsert');
      }
    });
    // R012: identical chunk order → identical ids and vectors regardless of batching.
    const ptsA = fakeA.calls.upserts.flatMap((p) => p.points);
    const ptsB = fakeB.calls.upserts.flatMap((p) => p.points);
    assert.strictEqual(ptsA.length, ptsB.length, 'same number of chunk points');
    for (let i = 0; i < ptsA.length; i++) {
      assert.strictEqual(ptsA[i].id, ptsB[i].id, `point ${i} id identical across batch sizes`);
      assert.deepStrictEqual(ptsA[i].vector, ptsB[i].vector, `point ${i} vector identical across batch sizes`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('(v) REGRESSION GUARD: classic CLI sync (default instance, no cap env) indexes ALL files — v2.4.0 behaviour', async () => {
  // The lazy/bounded machinery (files-per-sync cap, deferral) is EXCLUSIVE to the
  // isolated sync child. The classic CLI path (setup/sync, and the CLI context
  // lazy trigger that spawns `cli sync`) must never cap: a 60-file delta with no
  // GSD_QDRANT_SYNC_FILE_CAP set has to embed all 60 files in one run.
  const dir = makeTempProject();
  const files = [];
  for (let i = 0; i < 60; i++) files.push(writeCodeFile(dir, `big${String(i).padStart(2, '0')}.js`, uniqueCodeContent(`big${i}`)));
  const orphanId = GSDKnowledgeSync.prototype.makePointId('code', 'gone.js');
  const fake = makeFake({
    dir, codeFiles: files, pipeline: makePipeline([]),
    orphanPoints: [{ id: orphanId, payload: { project_id: 'gsd-bounded-test', source: 'gone.js', type: 'code' } }],
  });
  try {
    await withEnv({ [CAP_ENV]: undefined, [BATCH_ENV]: undefined }, async () => {
      const { result, captured } = await captureConsoleError(() => fake.syncToGsdMemory());
      assert.strictEqual(result.updated, 60, 'classic sync embeds ALL changed files — no cap');
      assert.strictEqual(result.deferred, 0, 'classic sync never defers');
      assert.strictEqual(captured, '', 'no cap/deferral log on the classic path');
    });
    const state = readState(fake);
    assert.ok(state.lastSync, 'lastSync advances on a complete classic sync');
    assert.strictEqual(fake.calls.deletes.length, 1, 'orphan cleanup runs on the classic path');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(vi) bounded mode is opt-in: boundedSync instance keeps the 50-file default cap with no env', async () => {
  const dir = makeTempProject();
  const files = [];
  for (let i = 0; i < 60; i++) files.push(writeCodeFile(dir, `blarge${String(i).padStart(2, '0')}.js`, uniqueCodeContent(`blarge${i}`)));
  const fake = makeFake({ dir, codeFiles: files, pipeline: makePipeline([]), boundedSync: true });
  try {
    await withEnv({ [CAP_ENV]: undefined, [BATCH_ENV]: undefined }, async () => {
      const { result } = await captureConsoleError(() => fake.syncToGsdMemory());
      assert.strictEqual(result.updated, 50, 'bounded child caps at the 50-file default');
      assert.strictEqual(result.deferred, 10, 'bounded child defers the overflow');
    });
    const state = readState(fake);
    assert.strictEqual(state.lastSync, undefined, 'bounded partial sync must NOT advance lastSync');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(iv) malformed cap/batch env falls back to defaults (NaN guard)', () => {
  const fake = Object.create(GSDKnowledgeSync.prototype);
  return withEnv({ [BATCH_ENV]: 'abc', [CAP_ENV]: '' }, () => {
    assert.strictEqual(fake.getSyncBatchSize(), 8, 'NaN batch env → default 8');
    // No boundedSync flag → classic path: NO default cap (Infinity).
    assert.strictEqual(fake.getSyncFileCap(), Infinity, 'empty cap env, unbounded mode → Infinity');
    fake.boundedSync = true;
    assert.strictEqual(fake.getSyncFileCap(), 50, 'empty cap env, bounded mode → default 50');
    fake.boundedSync = false;
    return withEnv({ [BATCH_ENV]: '0', [CAP_ENV]: '-3' }, () => {
      assert.strictEqual(fake.getSyncBatchSize(), 8, 'batch 0 (below min 1) → default');
      assert.strictEqual(fake.getSyncFileCap(), Infinity, 'negative cap, unbounded mode → Infinity');
      fake.boundedSync = true;
      assert.strictEqual(fake.getSyncFileCap(), 50, 'negative cap, bounded mode → default 50');
      fake.boundedSync = false;
      return withEnv({ [BATCH_ENV]: '1', [CAP_ENV]: '1' }, () => {
        assert.strictEqual(fake.getSyncBatchSize(), 1);
        assert.strictEqual(fake.getSyncFileCap(), 1);
      });
    });
  });
});

test('embedBatch: flat Tensor data with dims [N,dim] is reorganised per row', async () => {
  const fake = Object.create(GSDKnowledgeSync.prototype);
  fake.pipeline = makePipeline([]);
  fake.embeddingDimensions = DIM;
  const rows = await fake.embedBatch(['a', 'bb', 'ccc']);
  assert.strictEqual(rows.length, 3);
  for (const [i, t] of ['a', 'bb', 'ccc'].entries()) {
    assert.deepStrictEqual(rows[i], rowFor(t), `row ${i} matches the single-text vector for the same text`);
  }
});

test('negative: cap NOT reached → lastSync advances AND orphan cleanup runs (no full-sync regression)', async () => {
  const dir = makeTempProject();
  const files = ['g0.js', 'g1.js'].map((n) => writeCodeFile(dir, n, uniqueCodeContent(n)));
  const orphanId = GSDKnowledgeSync.prototype.makePointId('code', 'gone.js');
  const fake = makeFake({
    dir, codeFiles: files, pipeline: makePipeline([]),
    orphanPoints: [{ id: orphanId, payload: { project_id: 'gsd-bounded-test', source: 'gone.js', type: 'code' } }],
  });
  try {
    await withEnv({ [CAP_ENV]: '50' }, async () => {
      const { result, captured } = await captureConsoleError(() => fake.syncToGsdMemory());
      assert.strictEqual(result.updated, 2);
      assert.strictEqual(result.deferred, 0);
      assert.strictEqual(captured, '', 'no deferral log when cap is not reached');
    });
    const state = readState(fake);
    assert.ok(state.lastSync, 'lastSync advances on a complete sync');
    assert.strictEqual(fake.calls.deletes.length, 1, 'orphan cleanup delete runs');
    assert.deepStrictEqual(fake.calls.deletes[0].points, [orphanId]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});