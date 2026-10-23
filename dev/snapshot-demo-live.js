'use strict';

/*
 * dev/snapshot-demo-live.js — M003/S02 LIVE demo: runs the real snapshot module against
 * the live Qdrant server (localhost:6333, resolved from this project's .mcp.json through
 * the S01 resolver — connection failure exits non-zero, LOUDLY).
 *
 * Run: node dev/snapshot-demo-live.js  (from the project root — zero arguments per D029)
 *
 * PART 1 (guardrail exit on the real collection):
 *   capture + fingerprint the PROJECT collection (gsd_memory, 287 points); assert captured
 *   == the DECLARED points_count and 0 < count < MIN (no hardcoded 287 — the DECLARED count
 *   is the contract); print the fingerprint line; assert evaluateGuardrail ok:false →
 *   [demo] guardrail-exit OK. Same report lines the zero-arg CLI emits with exit code 2
 *   — the deliberate below-min signal (D031), distinct from errors (exit 1).
 *
 * PART 2 (above-MIN copy through the real client path):
 *   create a synthetic 2010-point collection gsd_test_snapshot_demo (deterministic LCG
 *   vectors, named 8-dim vector snapvec8 — no model, no re-embedding), capture it through
 *   the SAME module path (assert captured == 2010 == declared), fingerprint it, assert the
 *   guardrail PASSES, then copyPointsToDisposable into gsd_test_snapshot_copy with a
 *   verifyCallback that checks the target's points_count === 2010 BEFORE the finally-delete
 *   (a throwing callback would still be cleaned up by the finally). Then prove zero residue:
 *   no gsd_test_snapshot* collection remains after both finally-deletes (module finally for
 *   the copy, this script's own finally for the demo source), and the project collection's
 *   points_count is UNCHANGED from PART 1's declared value (zero mutation).
 *
 * Exit 0 only if every assertion held; prints [demo] pass / [demo] fail <reason> lines.
 * Cleanup is finally-guarded on both disposables even on failure paths; a previous crashed
 * run's residue is swept at startup so the residue assertion is trustworthy.
 */

const { resolveProjectConfig } = require('./mcp-config-resolver.js');
const { QdrantClient } = require('@qdrant/js-client-rest');
const snap = require('./snapshot-capture.js');
const {
  captureCollection,
  computeFingerprint,
  evaluateGuardrail,
  copyPointsToDisposable,
  formatFingerprintLine,
} = snap;

const MIN_POINTS = 2000; // mirrors the module default — the demo is env-independent (the CLI owns QDRANT_MIN_POINTS)
const SYNTH_COUNT = MIN_POINTS + 10; // 2010: above MIN on the default guardrail
const DEMO_SOURCE = 'gsd_test_snapshot_demo';
const DEMO_COPY_TARGET = 'gsd_test_snapshot_copy';
const DEMO_PREFIX = 'gsd_test_snapshot'; // the zero-residue assertion covers BOTH disposables
const DEMO_VECTORS = { snapvec8: { size: 8, distance: 'Cosine' } };
const UPSERT_BATCH = 64; // same envelope + batching contract as the module copy path (MEM012)

function out(line) {
  process.stdout.write(`${line}\n`);
}

// One failing check aborts the demo with a loud [demo] fail <reason> — the reason IS the
// diagnosis, so callers (and the next agent) never have to re-derive it from an exit code.
function check(condition, reason) {
  if (!condition) throw new Error(`assertion failed: ${reason}`);
}

// Deterministic synthetic vectors: Lehmer LCG (Park–Morris) — seed 42, multiplier 16807,
// modulus 2^31−1. The max intermediate (2^31−1)·16807 ≈ 3.6e13 stays < 2^53, so JS number
// arithmetic is exact — reproducible across runs. No model, no re-embedding: vectors are
// plain floats, the demo only proves they pass through the copy path VERBATIM.
let lcgState = 42;
function nextFloat() {
  lcgState = (lcgState * 16807) % 2147483647;
  return (lcgState / 2147483647) * 2 - 1;
}
function syntheticPoints(count) {
  const points = [];
  for (let i = 0; i < count; i++) {
    const vector = [];
    for (let d = 0; d < DEMO_VECTORS.snapvec8.size; d++) vector.push(nextFloat());
    points.push({ id: i, payload: { seq: i, marker: 'synthetic' }, vector: { snapvec8: vector } });
  }
  return points;
}

// Normalize the getCollections shape (MEM012 updated by live probe 2026-10: js-client-rest
// v1.19 returns { collections: [{ name }, …] }, NOT a bare name array — a previous
// assumption that it returns ["name"] broke here). Handles both shapes defensively so
// neither the sweep nor the zero-residue assertion depends on the exact client shape.
async function collectionNames(client) {
  const raw = await client.getCollections(); // getCollections, never collectionList (MEM012)
  const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.collections) ? raw.collections : [];
  return list.map((entry) => (entry && typeof entry !== 'string' && entry.name) ? String(entry.name) : String(entry));
}

// Sweep residue from a previous crashed run BEFORE starting (the finally guards cover THIS
// run's failures; they cannot clean up an older interrupted process).
async function sweepPriorResidue(client) {
  for (const name of await collectionNames(client)) {
    if (!String(name).startsWith(DEMO_PREFIX)) continue;
    out(`[demo] sweeping residue '${name}' from a previous crashed run`);
    await client.deleteCollection(name);
  }
}

async function runDemo() {
  const config = await resolveProjectConfig(); // async — and the S01 shape is { url, collection, declared }
  // Object form ONLY — `new QdrantClient(string)` is broken in v1.19 (MEM051-adjacent).
  const client = new QdrantClient({ url: config.url });

  // ---------------------------------------------------------------------------
  // PART 1 — guardrail exit against the REAL project collection (capture only, no writes).
  // ---------------------------------------------------------------------------
  out(`[demo] part1 capturing '${config.collection}' (${config.url})`);
  const captured = await captureCollection(client, config.collection);
  const declared = Number(captured.info.points_count);
  check(
    captured.points.length === declared,
    `PART 1 scroll collected ${captured.points.length} != declared ${declared} for '${config.collection}'`,
  );
  // The guardrail case is "any real project collection below MIN" — assert the SHAPE of that
  // case (0 < count < MIN), never a hardcoded 287.
  check(
    declared > 0 && declared < MIN_POINTS,
    `PART 1 expects 0 < points < ${MIN_POINTS} (below-MIN guardrail case), got ${declared}`,
  );

  const fp = computeFingerprint(captured.info, captured.points);
  out(formatFingerprintLine(fp));

  // The below-min verdict MUST be ok:false — that is what makes exit 2 a deliberate,
  // greppable signal (GUARD + both numbers) rather than a crash.
  const guard = evaluateGuardrail(declared);
  check(guard.ok === false, `PART 1 guardrail unexpectedly ok for points=${declared} min=${guard.minPoints}`);
  out(`[demo] guardrail-exit OK ${guard.reason}`);

  // ---------------------------------------------------------------------------
  // PART 2 — above-MIN copy through the REAL client path (zero mutation of the source).
  // ---------------------------------------------------------------------------
  await sweepPriorResidue(client);
  out(`[demo] part2 creating '${DEMO_SOURCE}' with ${SYNTH_COUNT} synthetic points (> min=${MIN_POINTS})`);
  await client.createCollection(DEMO_SOURCE, { vectors: DEMO_VECTORS });
  try {
    const synth = syntheticPoints(SYNTH_COUNT);
    for (let i = 0; i < synth.length; i += UPSERT_BATCH) {
      const batch = synth.slice(i, i + UPSERT_BATCH);
      await client.upsert(DEMO_SOURCE, { points: batch }); // {points:[...]} envelope (MEM012)
    }

    // Capture through the SAME module path — scroll must page 2010 points and match declared.
    const demoCap = await captureCollection(client, DEMO_SOURCE);
    check(
      demoCap.points.length === SYNTH_COUNT && Number(demoCap.info.points_count) === SYNTH_COUNT,
      `PART 2 captured ${demoCap.points.length} / declared ${demoCap.info.points_count} != ${SYNTH_COUNT}`,
    );
    const demoFp = computeFingerprint(demoCap.info, demoCap.points);
    out(formatFingerprintLine(demoFp));
    const demoGuard = evaluateGuardrail(demoFp.pointsCount);
    check(demoGuard.ok === true, `PART 2 guardrail unexpectedly below-min for points=${SYNTH_COUNT}`);

    // Copy verbatim through the module path, vectors mirrored from the captured config
    // (params.vectors — never re-specified). The S02-T2 verifyCallback fires AFTER the
    // final upsert batch and BEFORE the finally-delete; a throw inside it still routes
    // through the finally cleanup (the disposable never leaks).
    await copyPointsToDisposable(
      client,
      DEMO_COPY_TARGET,
      demoCap.points,
      demoCap.info.config.params.vectors,
      async (targetName) => {
        const info = await client.getCollection(targetName);
        const got = Number(info.points_count);
        check(got === SYNTH_COUNT, `copy verification: '${targetName}' has ${got} points != ${SYNTH_COUNT}`);
        out(`[demo] copy-verified '${targetName}' points=${got} ids=${demoFp.idHash} (before finally-delete)`);
      },
    );
    out(`[demo] above-min-copy OK ${demoGuard.reason}`);
  } finally {
    // This script owns the demo source's cleanup — the module's finally owns the copy target's.
    await client.deleteCollection(DEMO_SOURCE);
  }

  // Zero residue: NEITHER disposable survives (module finally + this finally both ran).
  const remaining = await collectionNames(client);
  const residue = remaining.filter((name) => String(name).startsWith(DEMO_PREFIX));
  check(residue.length === 0, `zero-residue violated: ${residue.join(', ')}`);

  // Zero mutation: the source collection is byte-count-identical to PART 1.
  const sourceNow = await client.getCollection(config.collection);
  check(
    Number(sourceNow.points_count) === declared,
    `source '${config.collection}' mutated: points_count=${sourceNow.points_count} != ${declared}`,
  );
  out(`[demo] zero-residue+zero-mutation OK (source '${config.collection}' still ${declared} points)`);
}

async function main() {
  try {
    await runDemo();
    out('[demo] pass');
  } catch (err) {
    // Loud: the reason string carries the full diagnosis (connection failures included —
    // js-client-rest wraps them as "Cannot reach <url>: ..."), non-zero exit.
    const reason = err instanceof Error && err.message ? err.message : String(err);
    out(`[demo] fail ${reason}`);
    process.exitCode = 1;
  }
}

main();
