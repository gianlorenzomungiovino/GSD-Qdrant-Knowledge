'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

// Offline contract for the ISOLATED lazy delta-sync delegation (M005/S01-T2, D048/MEM155).
// No Qdrant, no embedding, no real child process: we drive
// GSDKnowledgeSync.prototype.triggerIsolatedSync / _spawnSyncChildProcess on a stub
// instance (same pattern as lazy-sync-contract.test.js) and patch node:child_process
// .spawn at call time (the template resolves it lazily via the module namespace).
//
// Done-when coverage:
//  (a) lock held OR no file changes → zero spawns
//  (b) real delta + no lock → exactly one spawn with execPath + entry path + '--project'
//  (c) spawner that throws / child emitting 'error' → no throw to the caller, stderr only
//  (d) simulated burst: first trigger "spawns" (writes the lock), second → skip
// Plus: stdout purity — triggerIsolatedSync never calls console.log (MCP stdout rule).
const { GSDKnowledgeSync } = require('../src/gsd-qdrant-template.js');
const childProcess = require('node:child_process');

const TEMPLATE_DIR = path.dirname(require.resolve('../src/gsd-qdrant-template.js'));
const CHILD_ENTRY = path.join(TEMPLATE_DIR, 'gsd-qdrant-sync-child.js');

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-isodeleg-'));
  const file = path.join(dir, 'auth.js');
  fs.writeFileSync(file, 'const a = 1;', 'utf8');
  return { dir, file };
}

// Stub instance: real prototype guards (hasFileChangesSinceLastSync, isSyncLockHeld,
// isSyncInFlight) over a temp project; no constructor, no QdrantClient, no pipeline.
function makeStub({ dir, lastSync = null, indexedPaths = [], walkFiles = [], docFiles = [] }) {
  const fake = Object.create(GSDKnowledgeSync.prototype);
  fake.spawns = [];
  fake._syncDelegatePending = false;
  // Route the cross-process lock AND the background-sync cooldown marker into the
  // temp project, never the repo .gsd.
  fake._syncLockPath = () => path.join(dir, '.qdrant-sync.lock');
  fake._bgSyncCooldownPath = () => path.join(dir, '.qdrant-bg-sync.json');
  fake.loadSyncState = async () => {
    const state = { lastSync };
    for (const p of indexedPaths) state[`indexed_code\x01${p}`] = { path: p };
    return state;
  };
  fake.walkProjectDocs = async () => docFiles;
  fake.walkProjectCode = async () => walkFiles;
  fake.toProjectRelative = (f) => path.basename(f);
  fake.syncToGsdMemory = async () => { throw new Error('syncToGsdMemory must not run in-process'); };
  return fake;
}

// Default seam stub: records the call, does NOT spawn anything.
function stubSpawner(fake) {
  fake._spawnSyncChildProcess = function () { fake.spawns.push(arguments); };
}

// Patch node:child_process.spawn (the template reads it via the namespace at call
// time). Returns a restore function. fakeSpawn receives (...args).
function patchSpawn(fakeSpawn) {
  const orig = childProcess.spawn;
  childProcess.spawn = fakeSpawn;
  return () => { childProcess.spawn = orig; };
}

function fakeChild() {
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  child.unref = () => {};
  return child;
}

// Capture console.error / console.log for the duration of fn.
async function captureConsole(fn) {
  const errs = [];
  const logs = [];
  const origErr = console.error;
  const origLog = console.log;
  console.error = (...a) => errs.push(a.join(' '));
  console.log = (...a) => logs.push(a.join(' '));
  try {
    await fn();
  } finally {
    console.error = origErr;
    console.log = origLog;
  }
  return { errs, logs };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

// ─── (a) Guards block the delegation → zero spawns ────────────────────────────

test('(a1) live lock held by another process → zero spawns', async () => {
  const { dir } = makeTempProject();
  const fake = makeStub({ dir });
  stubSpawner(fake);
  // Another live process holds the lock: write OUR pid — process.kill(pid,0) succeeds.
  fs.writeFileSync(path.join(dir, '.qdrant-sync.lock'), String(process.pid));
  const { errs } = await captureConsole(async () => {
    const r = await fake.triggerIsolatedSync();
    assert.strictEqual(r, false);
  });
  assert.strictEqual(fake.spawns.length, 0);
  assert.strictEqual(errs.length, 0, 'skip must not log by default (GSD_QDRANT_VERBOSE unset)');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('(a2) no file changes since last sync → zero spawns', async () => {
  const { dir, file } = makeTempProject();
  fs.utimesSync(file, new Date(0), new Date(0));
  const fake = makeStub({ dir, lastSync: new Date().toISOString(), indexedPaths: ['auth.js'], walkFiles: [file] });
  stubSpawner(fake);
  const r = await fake.triggerIsolatedSync();
  assert.strictEqual(r, false);
  assert.strictEqual(fake.spawns.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ─── (b) Real delta + no lock → exactly one spawn, correct argv/stdio ────────

test('(b) real delta + no lock → one spawn with execPath + child entry + --project', async () => {
  const { dir, file } = makeTempProject();
  // Never synced (lastSync null) → real change. No lock file present.
  const fake = makeStub({ dir, lastSync: null, indexedPaths: [], walkFiles: [file] });
  const calls = [];
  const child = fakeChild();
  const restore = patchSpawn((...args) => { calls.push(args); return child; });
  try {
    const r = await fake.triggerIsolatedSync();
    assert.strictEqual(r, true);
    assert.strictEqual(calls.length, 1, 'spawn called exactly once');
    const [exe, argv, opts] = calls[0];
    assert.strictEqual(exe, process.execPath);
    assert.strictEqual(argv[0], CHILD_ENTRY, 'first arg is the dedicated child entry');
    assert.ok(fs.existsSync(CHILD_ENTRY), 'child entry file exists');
    assert.strictEqual(argv[1], '--project');
    assert.strictEqual(typeof argv[2], 'string');
    assert.ok(path.isAbsolute(argv[2]), '--project receives an absolute root');
    assert.strictEqual(opts.detached, true);
    assert.deepStrictEqual(opts.stdio, ['ignore', 'ignore', 'pipe'], 'stdout/stdin ignored, stderr piped');
    assert.strictEqual(opts.cwd, argv[2], 'cwd is the project root');
    // Pending flag stays set while the child is alive (not closed yet).
    assert.strictEqual(fake._syncDelegatePending, true);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Child close clears the pending flag → later triggers may delegate again.
  child.emit('close', 0);
  assert.strictEqual(fake._syncDelegatePending, false);
});

// ─── (c) Spawn failures degrade to stderr, never throw (M004) ────────────────

test('(c1) spawner stub that throws → no throw to caller, message on stderr', async () => {
  const { dir, file } = makeTempProject();
  const fake = makeStub({ dir, lastSync: null, indexedPaths: [], walkFiles: [file] });
  fake._spawnSyncChildProcess = () => { throw new Error('ENOENT fake spawn failure'); };
  const { errs, logs } = await captureConsole(async () => {
    const r = await fake.triggerIsolatedSync(); // must NOT reject
    assert.strictEqual(r, false);
  });
  assert.strictEqual(fake.spawns.length, 0, 'throwing spawner was never reached via the real seam');
  assert.strictEqual(logs.length, 0, 'never console.log');
  assert.strictEqual(errs.length, 1);
  assert.match(errs[0], /ENOENT fake spawn failure/);
  assert.strictEqual(fake._syncDelegatePending, false, 'pending flag reset after failure');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('(c2) child_process.spawn throwing synchronously → no throw, stderr only, flag reset', async () => {
  const { dir, file } = makeTempProject();
  const fake = makeStub({ dir, lastSync: null, indexedPaths: [], walkFiles: [file] });
  const restore = patchSpawn(() => { throw new Error('spawn EACCES'); });
  let result;
  const { errs, logs } = await captureConsole(async () => {
    result = await fake.triggerIsolatedSync(); // must NOT reject
  });
  restore();
  assert.strictEqual(result, false);
  assert.strictEqual(logs.length, 0);
  assert.strictEqual(errs.length, 1);
  assert.match(errs[0], /spawn EACCES/);
  assert.strictEqual(fake._syncDelegatePending, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('(c3) child emits "error" after spawn → no throw, stderr only, flag reset', async () => {
  const { dir, file } = makeTempProject();
  const fake = makeStub({ dir, lastSync: null, indexedPaths: [], walkFiles: [file] });
  const child = fakeChild();
  const restore = patchSpawn(() => child);
  let result;
  await captureConsole(async () => {
    result = await fake.triggerIsolatedSync();
  });
  assert.strictEqual(result, true); // spawn was initiated; the failure is async
  let errs;
  ({ errs } = await captureConsole(async () => {
    child.emit('error', new Error('kill EPERM'));
    await tick();
  }));
  restore();
  assert.strictEqual(errs.length, 1);
  assert.match(errs[0], /kill EPERM/);
  assert.strictEqual(fake._syncDelegatePending, false, 'error clears the pending flag');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ─── (d) Simulated burst: one child, not a storm ──────────────────────────────

test('(d) burst: first trigger spawns + writes lock, later triggers skip until close', async () => {
  const { dir, file } = makeTempProject();
  const fake = makeStub({ dir, lastSync: null, indexedPaths: [], walkFiles: [file] });
  // Spawner stub that simulates the child: writes the lock synchronously (like the
  // real child does via acquireSyncLock) and never clears the pending flag by itself.
  fake._spawnSyncChildProcess = function () {
    fake.spawns.push(arguments);
    fs.writeFileSync(fake._syncLockPath(), String(process.pid));
    return true; // real spawner returns true when a child was spawned
  };

  const first = await fake.triggerIsolatedSync();
  assert.strictEqual(first, true);
  assert.strictEqual(fake.spawns.length, 1);

  // Burst while the child holds the lock: no second spawn (lock guard).
  for (let i = 0; i < 3; i++) {
    const r = await fake.triggerIsolatedSync();
    assert.strictEqual(r, false, `burst call ${i + 1} skipped`);
  }
  assert.strictEqual(fake.spawns.length, 1, 'still exactly one spawn during the burst');

  // Child exited (lock gone) but its close event has not fired yet: the in-process
  // pending flag must still block a double-spawn in this window.
  fs.rmSync(fake._syncLockPath());
  const r = await fake.triggerIsolatedSync();
  assert.strictEqual(r, false, 'pending flag blocks the window before close');
  assert.strictEqual(fake.spawns.length, 1);

  // Child closes → pending cleared → the next real delta may delegate again.
  // Cooldown is disabled HERE: this test pins the burst/pending mechanics; the
  // background-sync cooldown has its own contract in sync-resource-control-contract.test.js.
  const savedCooldown = process.env.GSD_QDRANT_SYNC_COOLDOWN_MS;
  process.env.GSD_QDRANT_SYNC_COOLDOWN_MS = '0';
  try {
    fake._syncDelegatePending = false;
    const after = await fake.triggerIsolatedSync();
    assert.strictEqual(after, true);
    assert.strictEqual(fake.spawns.length, 2);
  } finally {
    if (savedCooldown === undefined) delete process.env.GSD_QDRANT_SYNC_COOLDOWN_MS;
    else process.env.GSD_QDRANT_SYNC_COOLDOWN_MS = savedCooldown;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// ─── stdout purity: the whole path uses console.error only ───────────────────

test('stdout purity: triggerIsolatedSync never calls console.log on any path', async () => {
  const { dir, file } = makeTempProject();
  const fake = makeStub({ dir, lastSync: null, indexedPaths: [], walkFiles: [file] });
  stubSpawner(fake);
  const child = fakeChild();
  const restore = patchSpawn(() => child);
  const { logs } = await captureConsole(async () => {
    await fake.triggerIsolatedSync(); // spawn path
    await fake.triggerIsolatedSync(); // pending path
  });
  restore();
  child.emit('close', 0);
  assert.deepStrictEqual(logs, []);
  fs.rmSync(dir, { recursive: true, force: true });
});