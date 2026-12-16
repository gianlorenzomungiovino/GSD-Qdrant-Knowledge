'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

// Offline contract for the lazy delta-sync guards (S05). No Qdrant, no embedding:
// we drive GSDKnowledgeSync.prototype methods on a stub instance whose
// syncToGsdMemory / walks / loadSyncState are replaced, so only the two guard
// conditions (in-flight AND real file changes) are exercised.
const { GSDKnowledgeSync } = require('../src/gsd-qdrant-template.js');

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-lazy-'));
  const file = path.join(dir, 'auth.js');
  fs.writeFileSync(file, 'const a = 1;', 'utf8');
  return { dir, file };
}

function makeStub({ lastSync, indexedPaths = [], walkFiles = [], docFiles = [], dir }) {
  const fake = Object.create(GSDKnowledgeSync.prototype);
  fake.calls = 0;
  // Route the cross-process lock into the temp project, never the repo .gsd.
  fake._syncLockPath = () => path.join(dir, '.qdrant-sync.lock');
  fake.loadSyncState = async () => {
    const state = { lastSync };
    for (const p of indexedPaths) state[`indexed_code\x01${p}`] = { path: p };
    return state;
  };
  fake.walkProjectDocs = async () => docFiles;
  fake.walkProjectCode = async () => walkFiles;
  fake.toProjectRelative = (f) => path.basename(f);
  fake.syncToGsdMemory = async () => {
    fake.calls += 1;
    return { total: 1, updated: 1, deleted: 0 };
  };
  return fake;
}

test('syncIfStale: no changes since last sync → no-op', async () => {
  const { dir, file } = makeTempProject();
  // lastSync in the future relative to file mtime AND file already indexed → nothing changed.
  fs.utimesSync(file, new Date(0), new Date(0));
  const fake = makeStub({ lastSync: new Date(Date.now() + 60000).toISOString(), walkFiles: [file], indexedPaths: ['auth.js'], dir });
  assert.strictEqual(await fake.hasFileChangesSinceLastSync(), false);
  assert.strictEqual(await fake.syncIfStale({ silent: true }), false);
  assert.strictEqual(fake.calls, 0);
});

test('syncIfStale: never synced (lastSync null) → sync runs', async () => {
  const { dir, file } = makeTempProject();
  const fake = makeStub({ lastSync: null, walkFiles: [file], dir });
  assert.strictEqual(await fake.hasFileChangesSinceLastSync(), true);
  assert.strictEqual(await fake.syncIfStale({ silent: true }), true);
  assert.strictEqual(fake.calls, 1);
});

test('syncIfStale: file touched after last sync → sync runs once', async () => {
  const { dir, file } = makeTempProject();
  const fake = makeStub({ lastSync: new Date(0).toISOString(), walkFiles: [file], dir }); // mtime > epoch
  assert.strictEqual(await fake.syncIfStale({ silent: true }), true);
  assert.strictEqual(fake.calls, 1);
});

test('syncIfStale: deleted indexed file counts as a change', async () => {
  const { dir } = makeTempProject();
  const fake = makeStub({ lastSync: new Date(Date.now() + 60000).toISOString(), indexedPaths: ['gone.js'], walkFiles: [], dir });
  assert.strictEqual(await fake.hasFileChangesSinceLastSync(), true);
  assert.strictEqual(await fake.syncIfStale({ silent: true }), true);
});

test('syncIfStale: in-flight guard blocks concurrent syncs', async () => {
  const { dir, file } = makeTempProject();
  const fake = makeStub({ lastSync: new Date(0).toISOString(), walkFiles: [file], dir });
  // A sync that takes a tick, so the second call observes _syncInProgress === true.
  fake.syncToGsdMemory = async () => {
    fake.calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { total: 1, updated: 1, deleted: 0 };
  };
  const first = fake.syncIfStale({ silent: true });
  assert.strictEqual(fake._syncInProgress, true);
  // While the first sync is in flight, a second call must not start another one.
  assert.strictEqual(await fake.syncIfStale({ silent: true }), false);
  assert.strictEqual(fake.calls, 0, 'the second call must not enter syncToGsdMemory');
  assert.strictEqual(await first, true);
  assert.strictEqual(fake.calls, 1);
  assert.strictEqual(fake._syncInProgress, false);
  // After completion the flag is cleared; changes still present → next sync allowed.
  assert.strictEqual(await fake.syncIfStale({ silent: true }), true);
  assert.strictEqual(fake.calls, 2);
});

test('hasFileChangesSinceLastSync: structural NEW file counts even when mtime is older than lastSync', async () => {
  const { dir, file } = makeTempProject();
  fs.utimesSync(file, new Date(0), new Date(0)); // mtime older than lastSync
  const fake = makeStub({ lastSync: new Date(Date.now() + 60000).toISOString(), walkFiles: [file], indexedPaths: [], dir });
  assert.strictEqual(await fake.hasFileChangesSinceLastSync(), true, 'a file present locally but not indexed = new = needs sync');
  assert.strictEqual(await fake.syncIfStale({ silent: true }), true);
  assert.strictEqual(fake.calls, 1);
});

test('hasFileChangesSinceLastSync: near-empty doc stub is NOT treated as new (no sync-storm)', async () => {
  const { dir } = makeTempProject();
  const stubDoc = path.join(dir, 'tiny.md');
  fs.writeFileSync(stubDoc, 'hi', 'utf8'); // < 100 bytes → sync skips it
  const fake = makeStub({ lastSync: new Date(Date.now() + 60000).toISOString(), walkFiles: [], docFiles: [stubDoc], indexedPaths: [], dir });
  assert.strictEqual(await fake.hasFileChangesSinceLastSync(), false);
});

test('hasFileChangesSinceLastSync: LICENSE doc is NOT treated as new', async () => {
  const { dir } = makeTempProject();
  const lic = path.join(dir, 'LICENSE.md');
  fs.writeFileSync(lic, 'Apache-2.0 boilerplate text that is long enough to exceed the stub threshold by many characters', 'utf8');
  const fake = makeStub({ lastSync: new Date(Date.now() + 60000).toISOString(), walkFiles: [], docFiles: [lic], indexedPaths: [], dir });
  assert.strictEqual(await fake.hasFileChangesSinceLastSync(), false);
});

test('syncIfStale non tocca console.log (silent accettato ma ignorato)', async () => {
  // M005/S04: la soppressione stdout è rimossa — syncIfStale accetta {silent:true}
  // per compatibilità di firma ma non sostituisce mai console.log. La chiamata
  // console.log del percorso sync deve passare intatta attraverso lo spy.
  const { dir, file } = makeTempProject();
  const fake = makeStub({ lastSync: null, walkFiles: [file], dir });
  const orig = console.log;
  const calls = [];
  console.log = (...args) => calls.push(args);
  try {
    fake.syncToGsdMemory = async () => { console.log('Sync complete'); return { total: 1, updated: 1, deleted: 0 }; };
    assert.strictEqual(await fake.syncIfStale({ silent: true }), true, 'return value must not change');
    // Se _suppressStdout fosse ancora presente sostituirebbe il nostro spy con un
    // no-op e la chiamata andrebbe persa — uno spy non vuoto prova il pass-through.
    assert.ok(calls.length > 0, 'console.log call must pass through (no suppression)');
  } finally {
    console.log = orig;
  }
  assert.strictEqual(console.log, orig, 'console.log must be restored');
});
