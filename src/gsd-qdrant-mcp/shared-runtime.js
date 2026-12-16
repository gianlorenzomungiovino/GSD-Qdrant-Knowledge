'use strict';

/**
 * Shared serving runtime for the MCP hot path (M005/S03-T1, report §7 fix #2 + #4).
 *
 * The MCP serving process must:
 *  (1) build ONE GSDKnowledgeSync per process — the ONNX pipeline is expensive and
 *      building it per-call was the old hot-path behaviour (fix #2: memoized singleton);
 *  (2) debounce the isolated lazy-sync trigger — a burst of auto_retrieve calls must
 *      not spawn sync children; at most one child fires after the window goes idle
 *      (fix #4: debounce/idle timer, GSD_QDRANT_SYNC_DEBOUNCE_MS, default 15000).
 *
 * This module deliberately does NOT require gsd-qdrant-template.js: the singleton
 * factory is INJECTED (getSharedSync(createInstance)), which keeps it fully
 * testable offline (index.js executes main() at require, so it cannot be required
 * in tests — the logic lives here instead).
 *
 * Stdout purity: MCP stdio transport owns stdout; NOTHING in this module ever
 * calls console.log. Diagnostics go to console.error (stderr) only.
 */

// ─── (1) Memoized singleton ─────────────────────────────────────────

// The memo holds the PROMISE returned by the factory, not the instance:
// concurrent callers share the same in-flight init() (no stampede), and the
// factory itself is invoked EXACTLY once per process on the happy path.
let sharedSyncPromise = null;

/**
 * Return the process-wide shared sync instance, initializing it exactly once.
 * @param {() => Promise<{init?: unknown}>|{init?: unknown>} createInstance factory that
 *        constructs GSDKnowledgeSync and awaits its init() (ONNX pipeline load).
 * @returns {Promise<object>} the shared instance.
 * On init failure the memo is CLEARED (the next call retries the factory) and the
 * error is re-thrown to the caller (index.js already has try/catch per tool).
 */
async function getSharedSync(createInstance) {
  if (!sharedSyncPromise) {
    sharedSyncPromise = (async () => {
      const instance = await createInstance();
      // Marker: initialized exactly once per process, stderr only (stdout purity).
      if (process.env.GSD_QDRANT_VERBOSE === '1') {
        console.error('[shared-sync] pipeline singleton initialized');
      }
      return instance;
    })();
  }
  try {
    return await sharedSyncPromise;
  } catch (err) {
    // Init failed: drop the memo so the NEXT call can retry the factory.
    // (The memo is still the promise we awaited — a concurrent retry could only
    // replace it AFTER this rejection settles, so clearing unconditionally is safe.)
    sharedSyncPromise = null;
    throw err;
  }
}

/** Test seam: drop the memoized singleton (tests run many scenarios per process). */
function _resetSharedSync() {
  sharedSyncPromise = null;
}

// ─── (2) Debounce window env ────────────────────────────────────────

/** D053 pattern: GSD_QDRANT_SYNC_DEBOUNCE_MS, default 15000, NaN-guarded, floor 0. */
function getSyncDebounceMs() {
  const n = parseInt(process.env.GSD_QDRANT_SYNC_DEBOUNCE_MS, 10);
  if (!Number.isFinite(n)) return 15000;
  return Math.max(0, n);
}

// ─── (3) Debounced sync trigger scheduler ───────────────────────────

/**
 * Coalescing debounce scheduler for the isolated sync trigger.
 * Each noteRetrieval() RESETS an unref'd timer; the trigger fires AT MOST once
 * per idle window. Never throws: a throwing/rejecting trigger degrades to
 * console.error (stderr), never console.log.
 *
 * @param {{ debounceMs?: number, trigger: () => unknown }} opts
 * @returns {{ noteRetrieval: () => void, pending: () => boolean, dispose: () => void }}
 */
function createSyncTriggerScheduler({ debounceMs, trigger } = {}) {
  const ms = debounceMs === undefined ? getSyncDebounceMs() : debounceMs;
  let timer = null;

  const noteRetrieval = () => {
    if (timer) clearTimeout(timer); // coalescing: one timer max, each call resets it
    timer = setTimeout(() => {
      timer = null;
      try {
        const result = trigger();
        // Promise rejection (e.g. triggerIsolatedSync's internal never-throw already
        // swallows, but belt-and-suspenders) degrades to stderr.
        if (result && typeof result.catch === 'function') {
          result.catch((err) => {
            console.error('[shared-sync] isolated sync trigger failed:', (err && err.message) || err);
          });
        }
      } catch (err) {
        console.error('[shared-sync] isolated sync trigger failed:', (err && err.message) || err);
      }
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  };

  const pending = () => timer !== null;

  const dispose = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return { noteRetrieval, pending, dispose };
}

module.exports = { getSharedSync, getSyncDebounceMs, createSyncTriggerScheduler, _resetSharedSync };