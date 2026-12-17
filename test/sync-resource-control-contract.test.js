'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { GSDKnowledgeSync, capOnnxThreads } = require('../src/gsd-qdrant-template.js');

// Offline contract for the sync resource-control layer (post-v2.4.1 regression fixes):
//   1. capOnnxThreads — the universal, model-agnostic ONNX thread cap (session-option
//      injection through onnxruntime-node's InferenceSession.create);
//   2. atomic cross-process sync lock — no two processes may ever "hold" it at once
//      (the old check-then-overwrite allowed concurrent all-core ONNX sync pile-ups);
//   3. background-sync cooldown — repeated lazy triggers must not spawn a fresh
//      model-load + sync child every idle window;
//   4. crash-recovery exception — the cooldown must NEVER suppress the respawn
//      after a killed sync child (signal kill or stale lock with a dead pid).
// No Qdrant, no ONNX model load: the thread cap is exercised through an injected
// stub runtime; locks/cooldown run on stub instances over a temp project.

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-resctrl-'));
  fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
  return dir;
}

function makeStub(dir) {
  const fake = Object.create(GSDKnowledgeSync.prototype);
  // Route lock + cooldown marker into the temp project, never the repo .gsd.
  fake._syncLockPath = () => path.join(dir, '.gsd', '.qdrant-sync.lock');
  fake._bgSyncCooldownPath = () => path.join(dir, '.gsd', '.qdrant-bg-sync.json');
  return fake;
}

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

// ─── 1. Universal ONNX thread cap ────────────────────────────────────

test('capOnnxThreads: injects thread caps into session creation, preserving caller options', () => {
  const calls = [];
  const stubOrt = {
    InferenceSession: {
      create: function (buffer, options) { calls.push({ buffer, options }); return { session: true }; },
    },
  };
  assert.strictEqual(capOnnxThreads(3, stubOrt), true, 'cap newly applied');
  const ret = stubOrt.InferenceSession.create('buf', { executionProviders: ['x'] });
  assert.strictEqual(calls.length, 1, 'wrapped create invoked once');
  assert.strictEqual(calls[0].buffer, 'buf', 'model buffer passed through untouched');
  assert.strictEqual(calls[0].options.intraOpNumThreads, 3, 'intra-op cap injected');
  assert.strictEqual(calls[0].options.interOpNumThreads, 1, 'inter-op capped to 1');
  assert.deepStrictEqual(calls[0].options.executionProviders, ['x'], 'caller options preserved');
  assert.deepStrictEqual(ret, { session: true }, 'session return value passed through');
});

test('capOnnxThreads: cap WINS over conflicting options, is idempotent, rejects junk', () => {
  const calls = [];
  const stubOrt = { InferenceSession: { create: function (b, o) { calls.push(o); return 1; } } };
  capOnnxThreads(2, stubOrt);
  stubOrt.InferenceSession.create('b', { intraOpNumThreads: 99, interOpNumThreads: 9 });
  assert.strictEqual(calls[0].intraOpNumThreads, 2, 'cap wins over a conflicting caller option');
  assert.strictEqual(calls[0].interOpNumThreads, 1, 'inter-op cap wins');
  assert.strictEqual(capOnnxThreads(4, stubOrt), false, 'second cap is a no-op (idempotent)');
  assert.strictEqual(calls.length, 1, 'create not re-patched');
  // Junk inputs: rejected BEFORE touching any runtime (no require attempted).
  assert.strictEqual(capOnnxThreads(0), false, '0 threads rejected');
  assert.strictEqual(capOnnxThreads(NaN), false, 'NaN rejected');
  assert.strictEqual(capOnnxThreads(-2), false, 'negative rejected');
});

// ─── 2. Atomic cross-process sync lock ───────────────────────────────

test('atomic lock: free → acquire true, lock holds our pid', async () => {
  const dir = makeTempProject();
  const fake = makeStub(dir);
  try {
    assert.strictEqual(await fake.acquireSyncLock(), true, 'free lock acquired');
    assert.strictEqual(fs.readFileSync(fake._syncLockPath(), 'utf8').trim(), String(process.pid));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic lock: live holder (current pid) → acquire false, holder lock untouched', async () => {
  const dir = makeTempProject();
  const fake = makeStub(dir);
  try {
    fs.writeFileSync(fake._syncLockPath(), String(process.pid), 'utf8');
    assert.strictEqual(await fake.acquireSyncLock(), false, 'a live holder blocks the acquire');
    assert.strictEqual(fs.readFileSync(fake._syncLockPath(), 'utf8').trim(), String(process.pid),
      'the holder lock must remain untouched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic lock: stale holder (garbage / dead pid) → reclaimed, acquire true', async () => {
  const dir = makeTempProject();
  const fake = makeStub(dir);
  try {
    fs.writeFileSync(fake._syncLockPath(), 'not-a-pid', 'utf8');
    assert.strictEqual(await fake.acquireSyncLock(), true, 'garbage lock reclaimed');
    assert.strictEqual(fs.readFileSync(fake._syncLockPath(), 'utf8').trim(), String(process.pid));
    // A pid that cannot be alive is stale too.
    fs.writeFileSync(fake._syncLockPath(), '4199999', 'utf8');
    await fake.releaseSyncLock();
    fs.writeFileSync(fake._syncLockPath(), '4199999', 'utf8');
    assert.strictEqual(await fake.acquireSyncLock(), true, 'dead-pid lock reclaimed');
    assert.strictEqual(fs.readFileSync(fake._syncLockPath(), 'utf8').trim(), String(process.pid));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 3. Background-sync cooldown ─────────────────────────────────────

test('cooldown: no marker → off; mark → active; knob 0 disables; NaN → default 300000', async () => {
  const dir = makeTempProject();
  const fake = makeStub(dir);
  try {
    assert.strictEqual(await fake.isBackgroundSyncInCooldown(), false, 'no marker → no cooldown');
    await fake.markBackgroundSync();
    assert.strictEqual(await fake.isBackgroundSyncInCooldown(), true, 'just marked → in cooldown');
    assert.ok(fs.existsSync(fake._bgSyncCooldownPath()), 'marker file written');
    await withEnv({ GSD_QDRANT_SYNC_COOLDOWN_MS: '0' }, async () => {
      assert.strictEqual(fake.getSyncCooldownMs(), 0, '0 is a legal explicit disable');
      assert.strictEqual(await fake.isBackgroundSyncInCooldown(), false, 'knob 0 disables the cooldown');
    });
    await withEnv({ GSD_QDRANT_SYNC_COOLDOWN_MS: 'abc' }, async () => {
      assert.strictEqual(fake.getSyncCooldownMs(), 300000, 'NaN knob → 5 min default');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('triggerIsolatedSync: cooldown blocks the second spawn; knob 0 re-allows it', async () => {
  const dir = makeTempProject();
  const fake = makeStub(dir);
  try {
    fake._syncDelegatePending = false;
    fake.isSyncInFlight = async () => false;
    fake.hasFileChangesSinceLastSync = async () => true;
    let spawns = 0;
    fake._spawnSyncChildProcess = () => { spawns += 1; return true; };

    // First trigger: no marker yet → proceeds, spawns, and marks the cooldown.
    assert.strictEqual(await fake.triggerIsolatedSync(), true, 'first trigger spawns');
    assert.strictEqual(spawns, 1);
    assert.strictEqual(await fake.isBackgroundSyncInCooldown(), true, 'spawn marked the cooldown');

    // Second trigger inside the window → skipped WITHOUT spawning.
    fake._syncDelegatePending = false;
    assert.strictEqual(await fake.triggerIsolatedSync(), false, 'cooldown blocks the second trigger');
    assert.strictEqual(spawns, 1, 'no second child spawned');

    // Knob 0 → cooldown disabled → the trigger spawns again.
    await withEnv({ GSD_QDRANT_SYNC_COOLDOWN_MS: '0' }, async () => {
      fake._syncDelegatePending = false;
      assert.strictEqual(await fake.triggerIsolatedSync(), true, 'knob 0 re-allows spawning');
      assert.strictEqual(spawns, 2);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('crash recovery: cooldown never blocks the respawn after a killed sync child', async () => {
  const dir = makeTempProject();
  const fake = makeStub(dir);
  try {
    fake._syncDelegatePending = false;
    fake._syncChildCrashed = false;
    fake.isSyncInFlight = async () => false;
    fake.hasFileChangesSinceLastSync = async () => true;
    let spawns = 0;
    fake._spawnSyncChildProcess = () => { spawns += 1; return true; };

    // First trigger: spawns and marks the cooldown (the child is about to die).
    assert.strictEqual(await fake.triggerIsolatedSync(), true, 'first trigger spawns');
    assert.strictEqual(spawns, 1);
    assert.strictEqual(await fake.isBackgroundSyncInCooldown(), true, 'cooldown active');

    // isStaleSyncLock semantics: dead-pid lock = crash signature; live pid / no
    // lock file = not stale.
    fs.writeFileSync(fake._syncLockPath(), '4199999', 'utf8');
    assert.strictEqual(await fake.isStaleSyncLock(), true, 'dead-pid lock is a crash signature');
    fs.writeFileSync(fake._syncLockPath(), String(process.pid), 'utf8');
    assert.strictEqual(await fake.isStaleSyncLock(), false, 'live-pid lock is not stale');
    fs.unlinkSync(fake._syncLockPath());
    assert.strictEqual(await fake.isStaleSyncLock(), false, 'no lock file is not stale');

    // Cooldown + stale lock (child died mid-flight holding the lock) → respawn.
    fs.writeFileSync(fake._syncLockPath(), '4199999', 'utf8');
    fake._syncDelegatePending = false;
    assert.strictEqual(await fake.triggerIsolatedSync(), true, 'stale lock bypasses the cooldown');
    assert.strictEqual(spawns, 2, 'respawned after crash');

    // Cooldown + signal-crash flag (child killed before writing the lock) → respawn.
    fs.unlinkSync(fake._syncLockPath());
    fake._syncChildCrashed = true;
    fake._syncDelegatePending = false;
    assert.strictEqual(await fake.triggerIsolatedSync(), true, 'crash flag bypasses the cooldown');
    assert.strictEqual(spawns, 3, 'respawned after signal kill');

    // Cooldown WITHOUT crash evidence → still blocked (no busy-session spam).
    fake._syncChildCrashed = false;
    fake._syncDelegatePending = false;
    assert.strictEqual(await fake.triggerIsolatedSync(), false, 'cooldown still blocks clean busy sessions');
    assert.strictEqual(spawns, 3, 'no spawn without crash evidence');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});