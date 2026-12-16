'use strict';

const test = require('node:test');
const assert = require('node:assert');

// Offline contract for the shared serving runtime (M005/S03-T1, report §7 fix #2 + #4).
// No Qdrant, no ONNX pipeline, no real child process: the singleton factory is
// injected and the trigger is a stub. Same discipline as isolated-sync-delegation.test.js.
//
// Done-when coverage:
//  (a) singleton: factory + init invoked ONCE across N sequential calls and across
//      concurrent calls (shared promise identity — same instance object)
//  (b) init failure: memo cleared, retry possible on the next call, error re-thrown
//  (c) debounce: burst of noteRetrieval with a short window ⇒ trigger NOT called
//      during the window, called EXACTLY once after; repeated bursts stay coalesced;
//      pending()=false at steady state; dispose() kills the timer; debounceMs=0 fires
//  (d) trigger that throws / rejects ⇒ never propagated, message on stderr only
//  (e) stdout purity: zero console.log on every path
// Plus: getSyncDebounceMs env parsing (default 15000, NaN guard, floor 0) and the
// verbose marker appearing exactly once on stderr under GSD_QDRANT_VERBOSE=1.
const {
  getSharedSync,
  getSyncDebounceMs,
  createSyncTriggerScheduler,
  _resetSharedSync,
} = require('../src/gsd-qdrant-mcp/shared-runtime.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Capture console.error / console.log for the duration of fn.
async function captureConsole(fn) {
  const errs = [];
  const logs = [];
  const origErr = console.error;
  const origLog = console.log;
  console.error = (...args) => errs.push(args);
  console.log = (...args) => logs.push(args); // any console.log is a stdout-purity violation
  try {
    await fn({ errs, logs });
  } finally {
    console.error = origErr;
    console.log = origLog;
  }
  return { errs, logs };
}

// ─── (a) Singleton: factory + init exactly once ─────────────────────

test('singleton: factory invoked once across N sequential calls, same instance', async () => {
  _resetSharedSync();
  try {
    let calls = 0;
    let inits = 0;
    const factory = async () => {
      calls += 1;
      const instance = { init: async () => { inits += 1; }, tag: 'shared' };
      await instance.init(); // factory awaits init() — mirrors GSDKnowledgeSync.init()
      return instance;
    };
    const results = [];
    for (let i = 0; i < 5; i += 1) results.push(await getSharedSync(factory));
    assert.strictEqual(calls, 1, 'factory must be invoked exactly once per process');
    assert.strictEqual(inits, 1, 'init() must run exactly once per process');
    for (const r of results) assert.strictEqual(r, results[0], 'all callers share the same instance');
  } finally {
    _resetSharedSync();
  }
});

test('singleton: concurrent calls share the same in-flight promise (identity)', async () => {
  _resetSharedSync();
  try {
    let calls = 0;
    const instance = { tag: 'shared-concurrent' };
    const factory = async () => {
      calls += 1;
      await sleep(20); // simulate slow ONNX pipeline load
      return instance;
    };
    // Kick off 4 calls WITHOUT awaiting in between — they must all join the
    // single in-flight promise instead of spawning parallel factory runs.
    const [a, b, c, d] = await Promise.all([
      getSharedSync(factory),
      getSharedSync(factory),
      getSharedSync(factory),
      getSharedSync(factory),
    ]);
    assert.strictEqual(calls, 1, 'concurrent calls must not stampede the factory');
    assert.strictEqual(a, instance);
    assert.strictEqual(b, instance);
    assert.strictEqual(c, instance);
    assert.strictEqual(d, instance);
  } finally {
    _resetSharedSync();
  }
});

test('singleton: verbose marker on stderr exactly once under GSD_QDRANT_VERBOSE=1', async () => {
  _resetSharedSync();
  const origVerbose = process.env.GSD_QDRANT_VERBOSE;
  process.env.GSD_QDRANT_VERBOSE = '1';
  try {
    let calls = 0;
    const factory = async () => { calls += 1; return { tag: 'v' }; };
    const { errs, logs } = await captureConsole(async () => {
      await getSharedSync(factory);
      await getSharedSync(factory);
      await getSharedSync(factory);
    });
    const markers = errs.filter((args) => String(args[0]).includes('[shared-sync] pipeline singleton initialized'));
    assert.strictEqual(markers.length, 1, 'marker must appear exactly once on stderr');
    assert.strictEqual(calls, 1);
    assert.strictEqual(logs.length, 0, 'stdout purity: zero console.log');
  } finally {
    if (origVerbose === undefined) delete process.env.GSD_QDRANT_VERBOSE;
    else process.env.GSD_QDRANT_VERBOSE = origVerbose;
    _resetSharedSync();
  }
});

// ─── (b) Init failure: memo cleared, retry possible, error propagates ─

test('init failure: error re-thrown, memo cleared, next call retries the factory', async () => {
  _resetSharedSync();
  try {
    let calls = 0;
    const boom = new Error('ONNX pipeline load failed');
    const flakyFactory = async () => {
      calls += 1;
      if (calls === 1) throw boom;
      return { tag: 'recovered' };
    };
    // First call: propagates the error to the caller (index.js try/catch handles it).
    await assert.rejects(() => getSharedSync(flakyFactory), (err) => err === boom);
    // Second call: memo was cleared, so the factory runs AGAIN and succeeds.
    const recovered = await getSharedSync(flakyFactory);
    assert.strictEqual(calls, 2, 'retry must re-invoke the factory after a failed init');
    assert.strictEqual(recovered.tag, 'recovered');
    // And the memoized instance now sticks again.
    const again = await getSharedSync(flakyFactory);
    assert.strictEqual(again, recovered);
    assert.strictEqual(calls, 2, 'successful memo must not re-invoke the factory');
  } finally {
    _resetSharedSync();
  }
});

test('init failure: concurrent callers all see the rejection, factory runs once', async () => {
  _resetSharedSync();
  try {
    let calls = 0;
    const boom = new Error('shared failure');
    const factory = async () => { calls += 1; await sleep(10); throw boom; };
    const results = await Promise.allSettled([
      getSharedSync(factory),
      getSharedSync(factory),
      getSharedSync(factory),
    ]);
    assert.strictEqual(calls, 1, 'concurrent callers share the in-flight promise');
    for (const r of results) {
      assert.strictEqual(r.status, 'rejected');
      assert.strictEqual(r.reason, boom);
    }
  } finally {
    _resetSharedSync();
  }
});

// ─── (c) Debounce scheduler ──────────────────────────────────────────

test('debounce: burst inside the window ⇒ zero triggers; exactly one after idle', async () => {
  let fired = 0;
  const sched = createSyncTriggerScheduler({ debounceMs: 60, trigger: () => { fired += 1; } });
  try {
    // Burst of 5 calls at 10ms intervals — inside the 60ms window every call resets
    // the timer, so the trigger must NOT fire during the burst.
    for (let i = 0; i < 5; i += 1) {
      sched.noteRetrieval();
      await sleep(10);
    }
    assert.strictEqual(fired, 0, 'no trigger may fire during the burst window');
    assert.strictEqual(sched.pending(), true, 'a timer must be pending during the window');
    // Wait past the idle window (60ms debounce + margin).
    await sleep(120);
    assert.strictEqual(fired, 1, 'trigger must fire exactly once after the window goes idle');
    assert.strictEqual(sched.pending(), false, 'pending()=false at steady state');
  } finally {
    sched.dispose();
  }
});

test('debounce: repeated bursts stay coalesced into a single trigger per idle window', async () => {
  let fired = 0;
  const sched = createSyncTriggerScheduler({ debounceMs: 40, trigger: () => { fired += 1; } });
  try {
    for (let burst = 0; burst < 3; burst += 1) {
      sched.noteRetrieval();
      await sleep(15);
      sched.noteRetrieval();
    }
    assert.strictEqual(fired, 0, 'continuous activity must never fire the trigger');
    await sleep(100);
    assert.strictEqual(fired, 1, 'only the final idle window fires — bursts coalesce');
  } finally {
    sched.dispose();
  }
});

test('debounce: dispose() cancels the pending timer (trigger never fires)', async () => {
  let fired = 0;
  const sched = createSyncTriggerScheduler({ debounceMs: 30, trigger: () => { fired += 1; } });
  sched.noteRetrieval();
  assert.strictEqual(sched.pending(), true);
  sched.dispose();
  assert.strictEqual(sched.pending(), false, 'dispose() clears the timer');
  await sleep(80);
  assert.strictEqual(fired, 0, 'disposed scheduler must not fire');
  // dispose() twice is a safe no-op.
  sched.dispose();
});

test('debounce: debounceMs=0 fires on the next tick', async () => {
  let fired = 0;
  const sched = createSyncTriggerScheduler({ debounceMs: 0, trigger: () => { fired += 1; } });
  try {
    sched.noteRetrieval();
    assert.strictEqual(fired, 0, 'not synchronous');
    await sleep(15);
    assert.strictEqual(fired, 1, 'zero-window debounce fires promptly');
  } finally {
    sched.dispose();
  }
});

// ─── (d) Trigger failure never propagates ────────────────────────────

test('trigger that throws synchronously ⇒ never propagated, stderr only', async () => {
  const sched = createSyncTriggerScheduler({
    debounceMs: 10,
    trigger: () => { throw new Error('sync child spawn exploded'); },
  });
  try {
    const { errs, logs } = await captureConsole(async () => {
      sched.noteRetrieval();
      await sleep(60);
    });
    const fails = errs.filter((args) => String(args[0]).includes('[shared-sync] isolated sync trigger failed'));
    assert.strictEqual(fails.length, 1, 'failure degrades to exactly one stderr message');
    assert.ok(String(fails[0][1]).includes('sync child spawn exploded'));
    assert.strictEqual(logs.length, 0, 'stdout purity: zero console.log');
  } finally {
    sched.dispose();
  }
});

test('trigger that returns a rejecting promise ⇒ never propagated, stderr only', async () => {
  const sched = createSyncTriggerScheduler({
    debounceMs: 10,
    trigger: () => Promise.reject(new Error('triggerIsolatedSync rejection')),
  });
  try {
    const { errs, logs } = await captureConsole(async () => {
      sched.noteRetrieval();
      await sleep(60);
    });
    const fails = errs.filter((args) => String(args[0]).includes('[shared-sync] isolated sync trigger failed'));
    assert.strictEqual(fails.length, 1);
    assert.ok(String(fails[0][1]).includes('triggerIsolatedSync rejection'));
    assert.strictEqual(logs.length, 0, 'stdout purity: zero console.log');
  } finally {
    sched.dispose();
  }
});

// ─── (e) Env parsing: getSyncDebounceMs ─────────────────────────────

test('getSyncDebounceMs: default 15000, NaN guard, floor 0', () => {
  const orig = process.env.GSD_QDRANT_SYNC_DEBOUNCE_MS;
  try {
    delete process.env.GSD_QDRANT_SYNC_DEBOUNCE_MS;
    assert.strictEqual(getSyncDebounceMs(), 15000, 'unset ⇒ default 15000');
    process.env.GSD_QDRANT_SYNC_DEBOUNCE_MS = 'not-a-number';
    assert.strictEqual(getSyncDebounceMs(), 15000, 'NaN ⇒ default 15000');
    process.env.GSD_QDRANT_SYNC_DEBOUNCE_MS = '';
    assert.strictEqual(getSyncDebounceMs(), 15000, 'empty ⇒ default 15000');
    process.env.GSD_QDRANT_SYNC_DEBOUNCE_MS = '4000';
    assert.strictEqual(getSyncDebounceMs(), 4000, 'valid value honored');
    process.env.GSD_QDRANT_SYNC_DEBOUNCE_MS = '-500';
    assert.strictEqual(getSyncDebounceMs(), 0, 'negative ⇒ floored to 0');
    process.env.GSD_QDRANT_SYNC_DEBOUNCE_MS = '0';
    assert.strictEqual(getSyncDebounceMs(), 0, 'zero honored');
  } finally {
    if (orig === undefined) delete process.env.GSD_QDRANT_SYNC_DEBOUNCE_MS;
    else process.env.GSD_QDRANT_SYNC_DEBOUNCE_MS = orig;
  }
});

// ─── Stdout purity across every path ────────────────────────────────

test('stdout purity: no code path ever calls console.log', async () => {
  _resetSharedSync();
  try {
    const { errs, logs } = await captureConsole(async () => {
      // Happy-path singleton (with verbose marker on).
      const origVerbose = process.env.GSD_QDRANT_VERBOSE;
      process.env.GSD_QDRANT_VERBOSE = '1';
      await getSharedSync(async () => ({ tag: 'p' }));
      process.env.GSD_QDRANT_VERBOSE = origVerbose;
      // Failure path.
      _resetSharedSync();
      await assert.rejects(() => getSharedSync(async () => { throw new Error('x'); }));
      _resetSharedSync();
      // Scheduler fire with a failing trigger.
      const sched = createSyncTriggerScheduler({ debounceMs: 5, trigger: () => { throw new Error('y'); } });
      sched.noteRetrieval();
      await sleep(40);
      sched.dispose();
      // DebounceMs parsing.
      getSyncDebounceMs();
    });
    assert.strictEqual(logs.length, 0, 'console.log must never be called on any path');
    assert.ok(errs.length >= 2, 'stderr carries the marker + the trigger-failure message');
  } finally {
    _resetSharedSync();
  }
});