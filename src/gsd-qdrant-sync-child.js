#!/usr/bin/env node
'use strict';

// Standalone child entry for the isolated lazy delta-sync (M005/S01, D048/MEM155).
// Spawned detached by the MCP serving process (triggerIsolatedSync) so a crash/OOM
// in sync can never take down the stdio session. This script owns the SAME
// cross-process lock the in-process path uses (acquireSyncLock / isSyncLockHeld /
// releaseSyncLock are extended, never replaced).
//
// Contract:
//   - inherits env (QDRANT_URL, COLLECTION_NAME, GSD_QDRANT_* knobs) from the parent
//   - project root arrives via argv '--project <root>' (resolveProjectRoot reads it,
//     gsd-qdrant-template.js)
//   - logs EXCLUSIVELY to process.stderr — stdout must contain nothing (the parent
//     forwards this child's stderr to its own stderr; stdout is never JSON-RPC)
//   - exit 0 on success AND on lock contention (a burst must not look like a crash),
//     exit 1 on error with the message on stderr

// The template logs through console.log (progress, ensureCollection notices).
// Redirect it to stderr here so this entry point NEVER writes to stdout.
console.log = (...args) => process.stderr.write(args.join(' ') + '\n');

// Resource control: a detached background sync caps ONNX inference threads by
// default (knob: GSD_QDRANT_ONNX_THREADS) — it must never saturate every core.
if (!process.env.GSD_QDRANT_ONNX_THREADS) process.env.GSD_QDRANT_ONNX_THREADS = '2';

const { GSDKnowledgeSync } = require('./gsd-qdrant-template.js');

(async () => {
  // boundedSync: the files-per-sync cap (D049) is EXCLUSIVE to this isolated child —
  // the classic CLI sync path stays unbounded (v2.4.0 behaviour).
  const sync = new GSDKnowledgeSync({ boundedSync: true });

  // RSS guard (M005/S02, D049 report §7 #5): a sync that STARTS with RSS already
  // high is skipped gracefully instead of walking into an OOM. The skip is NOT a
  // crash — exit 0, no lock taken, no sync, nothing on stdout (isSyncRssOverBudget
  // never throws, so a guard failure never blocks the sync either).
  if (sync.isSyncRssOverBudget()) {
    let rssMb = '?';
    try { rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(0); } catch (_) {}
    const maxMb = Math.round(sync.getSyncRssMaxBytes() / (1024 * 1024));
    process.stderr.write(`[sync-child] skip: RSS above budget (${rssMb} MB > ${maxMb} MB) — deferring to next sync\n`);
    process.exit(0);
  }

  // Atomic cross-process acquire: FALSE = a live holder exists → exit cleanly
  // WITHOUT syncing and WITHOUT touching someone else's lock (burst guard).
  // Stale locks (dead pid) are reclaimed by the atomic acquire itself.
  const acquired = await sync.acquireSyncLock();
  if (!acquired) {
    process.stderr.write('[sync-child] sync lock held by a live process — skipping (burst guard)\n');
    process.exit(0);
  }

  // Peak-RSS sampler (M005/S02, D049): lightweight 500ms interval around
  // init()+syncToGsdMemory(). Always cleared in finally — an uncleared handle
  // would keep this process alive after sync ends.
  let peakRss = 0;
  const sampler = setInterval(() => {
    try {
      const rss = process.memoryUsage().rss;
      if (rss > peakRss) peakRss = rss;
    } catch (_) {}
  }, 500);

  let exitCode = 0;
  try {
    await sync.init();
    const summary = await sync.syncToGsdMemory();
    process.stderr.write(
      `[sync-child] done: total=${summary?.total ?? '?'} updated=${summary?.updated ?? '?'} deleted=${summary?.deleted ?? '?'} deferred=${summary?.deferred ?? 0}\n`,
    );
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    process.stderr.write(`[sync-child] sync failed: ${msg}\n`);
    exitCode = 1;
  } finally {
    // clearInterval FIRST: nothing after this point may re-arm or leak the handle.
    clearInterval(sampler);
    // Final synchronous sample so short syncs still report a truthful peak.
    try {
      const rss = process.memoryUsage().rss;
      if (rss > peakRss) peakRss = rss;
    } catch (_) {}
    process.stderr.write(`[sync-child] peak RSS: ${(peakRss / (1024 * 1024)).toFixed(1)} MB\n`);
    // Never-throw release: an unlink failure must not mask the sync outcome.
    await sync.releaseSyncLock();
  }

  process.exit(exitCode);
})().catch((err) => {
  // Last-resort guard: nothing may escape to stdout, and the exit code stays 1.
  const msg = err && err.message ? err.message : String(err);
  process.stderr.write(`[sync-child] fatal: ${msg}\n`);
  process.exit(1);
});