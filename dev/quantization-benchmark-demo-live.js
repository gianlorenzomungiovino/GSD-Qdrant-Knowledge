'use strict';

/*
 * dev/quantization-benchmark-demo-live.js — M003/S03 LIVE demo (S03-T2): the v2 quantization
 * benchmark run against the REAL Qdrant server (localhost:6333, resolved from THIS project's
 * .mcp.json through the S01 resolver — a dead server exits non-zero with an actionable
 * message, never a silent empty report).
 *
 * Run: node dev/quantization-benchmark-demo-live.js  (from the project root — zero arguments per D029)
 *
 * PART 1 (the ONLY honest outcome for today's real collection — a guardrail refusal):
 *   capture + fingerprint the PROJECT collection (gsd_memory) and assert captured === the
 *   DECLARED points_count (no hardcoded number anywhere — the declared count is the contract)
 *   and that it sits BELOW the guardrail min, print the fingerprint line and the
 *   [benchmark] declared= actual= line from live server truth (probeActualQuantization), assert
 *   evaluateGuardrail ok:false, then run the ZERO-ARGUMENT CLI path of the v2 tool
 *   (node:child_process spawnSync of dev/quantization-benchmark.js from the project root, so
 *   its resolver reads ./.mcp.json at that cwd) and assert it exits code 2 with the
 *   [benchmark] GUARD below-min line — and that it created ZERO gsd_test_* collections
 *   (the below-min refusal must not touch the server at all) → [demo] guardrail-exit OK.
 *
 * PART 2 (the five-setting machinery proven on a snapshot that IS above MIN):
 *   create a deterministic synthetic collection gsd_test_bench_demo_src of 2010 points with a
 *   NAMED vector (benchvec8, size 8, Cosine) from an inline LCG — no model, no embedding —
 *   then read ITS OWN getCollection().config.params.vectors back as the base vectorsConfig, so
 *   the merged copy config is proven derived from live server config and never hardcoded.
 *   Capture it through the S02 module path (assert captured === 2010 === declared), assert the
 *   guardrail passes, then call the benchmark module's runBenchmarkSettings over that snapshot:
 *   assert five rows exist (none, bits4, bits2, bits1_5, bits1), each row's recall-ann-vs-exact
 *   is in [0,1], each delta-recall-vs-none is a finite number with the 'none' reference row at
 *   exactly 0.00 (reported, never asserted non-zero for the others), storage evidence present,
 *   points === 2010 and probes === min(BENCH_MAX_PROBES, 2010) === 50 → print every BENCH row and
 *   each row's empirically accepted placement line, then [demo] above-min-rows OK.
 *
 * Cleanup: this script's finally deletes the synthetic source on EVERY path (the five benchmark
 * copies are deleted in the module's own finally, which runs even if an assertion above threw);
 * after cleanup, assert getCollections() shows zero gsd_test_bench_* residue and that gsd_memory's
 * points_count is UNCHANGED from PART 1's declared value ([demo] zero-residue+zero-mutation OK).
 * Residue from a PREVIOUS crashed run is swept at startup (any gsd_test_* prefix, since this demo
 * exercises both the CLI and the benchmark prefix) so the residue assertion is trustworthy.
 *
 * Exit 0 only if every assertion held; prints [demo] pass / [demo] fail <reason> lines —
 * the reason IS the diagnosis, so nobody re-derives it from an exit code.
 */

const { resolveProjectConfig, probeActualQuantization, formatQuantState } = require('./mcp-config-resolver.js');
const { captureCollection, computeFingerprint, evaluateGuardrail, formatFingerprintLine } = require('./snapshot-capture.js');
const { QdrantClient } = require('@qdrant/js-client-rest');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

// The benchmark module — the demo calls ONLY this module's measurement API
// (runBenchmarkSettings / buildMergedVectorsConfig / formatBenchRow / assertNoTestResidue) and its
// exported constants. It duplicates NO benchmark logic: no probe selection, no exact-kNN, no
// recall math, no row formatting, no copy creation lives in this file.
const bench = require('./quantization-benchmark.js');
const {
  runBenchmarkSettings,
  buildMergedVectorsConfig,
  formatBenchRow,
  assertNoTestResidue,
  assertRowsCoverSettings,
  SETTINGS,
  BENCH_MAX_PROBES,
  COLLECTION_PREFIX,
} = bench;

const MIN_POINTS = 2000;            // mirrors the module's DEFAULT_MIN_POINTS argument default — the demo is env-independent
const SYNTH_COUNT = MIN_POINTS + 10; // 2010: above MIN on the default guardrail, so the five-setting path actually runs
const DEMO_SOURCE = COLLECTION_PREFIX + 'demo_src'; // shares the benchmark prefix so the residue check covers it too
const RESIDUE_PREFIX = 'gsd_test_';  // the startup sweep + PART 1 assertion cover EVERY disposable this run owns
const CLI_PATH = path.join('dev', 'quantization-benchmark.js'); // spawned relative to the project root
// This file lives in dev/, so ONE dirname of its own directory IS the project root — the
// cwd the child runs in, where the resolver reads ./.mcp.json (D029). (An extra dirname here
// walks out of the project and the child then fails to find the CLI module.)
const CLI_PROJECT_ROOT = path.dirname(path.resolve(__dirname)); // this file lives in dev/, so ONE dirname is the root
const CLI_ABS_PATH = path.join(CLI_PROJECT_ROOT, CLI_PATH);     // root + 'dev/...' — never resolve(__dirname, 'dev/..'), which doubles dev/

function out(line) {
  process.stdout.write(`${line}\n`);
}

// One failing check aborts with a loud [demo] fail <reason> — the reason IS the diagnosis.
function check(condition, reason) {
  if (!condition) throw new Error(`assertion failed: ${reason}`);
}

// Deterministic synthetic vectors: Lehmer LCG (Park–Morris) — seed 42, multiplier 16807,
// modulus 2^31−1 (all intermediates < 2^53, so the arithmetic is exact and reproducible).
// NO model and no embedding: these are plain floats whose only job is to be real stored vectors
// the benchmark can measure — exactly what the real collection would supply above MIN.
const DEMO_VECTOR_NAME = 'benchvec8';
const DEMO_VECTOR_SIZE = 8;
const DEMO_VECTORS = { [DEMO_VECTOR_NAME]: { size: DEMO_VECTOR_SIZE, distance: 'Cosine' } };
const UPSERT_BATCH = 64; // the same envelope + batching contract as the module copy path (MEM012)
let lcgState = 42;
function nextFloat() {
  lcgState = (lcgState * 16807) % 2147483647;
  return (lcgState / 2147483647) * 2 - 1;
}
function syntheticPoints(count) {
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const vector = [];
    for (let d = 0; d < DEMO_VECTOR_SIZE; d += 1) vector.push(nextFloat());
    points.push({ id: i, payload: { seq: i, marker: 'synthetic' }, vector: { [DEMO_VECTOR_NAME]: vector } });
  }
  return points;
}

// Normalize the getCollections shape (MEM012: v1.19 returns { collections: [{name}] }, never a
// bare name array, and collectionList does not exist). Both shapes handled so no assertion here
// depends on the exact client envelope.
async function collectionNames(client) {
  const raw = await client.getCollections();
  const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.collections) ? raw.collections : [];
  return list.map((entry) => (entry && typeof entry !== 'string' && entry.name) ? String(entry.name) : String(entry));
}

// Sweep a PREVIOUS crashed run's residue BEFORE starting: this run's finallys cannot clean up an
// older interrupted process, and without the sweep the residue assertion below would be a lie.
async function sweepPriorResidue(client) {
  for (const name of await collectionNames(client)) {
    if (!String(name).startsWith(RESIDUE_PREFIX)) continue;
    out(`[demo] sweeping residue '${name}' from a previous crashed run`);
    try {
      await client.deleteCollection(name);
    } catch (err) {
      out(`[demo] cleanup warning: could not delete '${name}': ${String(err && err.message || String(err))}`);
    }
  }
}

async function runDemo() {
  const config = await resolveProjectConfig(); // async; shape is { url, collection, declared } (MEM012/D029)
  const client = new QdrantClient({ url: config.url }); // OBJECT form only — `new QdrantClient(string)` is broken in v1.19

  // A dead server must fail loudly and actionably, never as a silent empty report: captureCollection
  // throws "Cannot reach <url>" and main() prints [demo] fail <reason> with exit 1.
  await sweepPriorResidue(client);

  // ---------------------------------------------------------------------------
  // PART 1 — the real project collection, where the ONLY honest outcome is a refusal.
  // ---------------------------------------------------------------------------
  out(`[demo] part1 capturing '${config.collection}' (${config.url})`);
  const captured = await captureCollection(client, config.collection);
  const declared = Number(captured.info.points_count);
  check(
    captured.points.length === declared,
    `PART 1 scroll collected ${captured.points.length} != declared ${declared} for '${config.collection}'`,
  );
  // The guardrail case is "any real project collection below MIN" — assert the SHAPE of that
  // case (0 < count < MIN), never a hardcoded 287: the DECLARED count is the contract.
  check(
    declared > 0 && declared < MIN_POINTS,
    `PART 1 expects 0 < points < ${MIN_POINTS} (below-MIN guardrail case), got ${declared}`,
  );

  const fp = computeFingerprint(captured.info, captured.points);
  out(formatFingerprintLine(fp));

  // Declared-vs-actual quantization from LIVE server truth (the collection's own state, not a claim).
  const actual = await probeActualQuantization(config.url, config.collection);
  const declaredStr = formatQuantState(config.declared.mode, config.declared.turboBits);
  const actualStr = actual.quantized ? formatQuantState('turbo', actual.turboBits) : 'none';
  out(`[benchmark] declared=${declaredStr} actual=${actualStr}`);

  // The below-min verdict MUST be ok:false — that is what makes exit 2 a deliberate, greppable
  // signal rather than a crash.
  const guard = evaluateGuardrail(declared);
  check(guard.ok === false, `PART 1 guardrail unexpectedly ok for points=${declared} min=${guard.minPoints}`);

  // Run the ZERO-ARGUMENT CLI path of the v2 tool and prove it refuses with exit code 2 + the
  // GUARD line. spawnSync (not execSync) so a planned exit 2 is read as a value, not thrown as
  // an exception. GOTCHA (verified on node v22.23.2): the result's exit code is `status` — `code`
  // and `exitCode` are undefined there — so all three names are read defensively, never assumed.
  // cwd = the project root so the child's resolver reads ./.mcp.json there (D029).
  // The child's env is the parent's MINUS the two tuning overrides: the demo proves the tool's
  // DEFAULT guardrail path, and the module's argument default — not whatever a shell exported.
  const childEnv = Object.assign({}, process.env);
  delete childEnv.QDRANT_MIN_POINTS;
  delete childEnv.QDRANT_BENCH_MAX_PROBES;
  out(`[demo] spawning zero-argument CLI: node ${CLI_PATH} (expected exit 2 = guardrail refusal)`);
  const child = spawnSync(process.execPath, [CLI_ABS_PATH], { cwd: CLI_PROJECT_ROOT, env: childEnv });
  const childExit = child.status !== undefined && child.status !== null
    ? child.status
    : (child.code !== undefined && child.code !== null ? child.code : child.exitCode);
  const childStdout = String(child.stdout || '');
  const childStderr = String(child.stderr || '');
  if (childStdout) process.stdout.write(childStdout.replace(/^/gm, '[child] ')); // verbatim, prefixed so the child's report never masques as this demo's
  if (childStderr) process.stdout.write(childStderr.replace(/^/gm, '[child] '));
  if (child.error) {
    // A spawn-level failure (ENOENT, EPERM…) has no exit status at all — report it, never mask it.
    out(`[demo] spawn error: ${String(child.error && child.error.code || child.error)} while running ${CLI_ABS_PATH}`);
  }
  check(
    childExit === 2,
    `PART 1 CLI exited ${childExit}, expected 2 (guardrail refusal) — stderr: ${childStderr.slice(0, 200) || childStdout.slice(-200) || 'none'}`,
  );
  check(
    childStdout.indexOf('[benchmark] GUARD below-min') !== -1,
    `PART 1 CLI exited 2 but printed no '[benchmark] GUARD below-min' line — refusal is not greppable`,
  );

  // The refusal must be ZERO-touch: no gsd_test_* collection exists (the sweep above removed older
  // runs' residue, so anything present here was created by PART 1).
  const part1Residue = assertNoTestResidue(await client.getCollections(), RESIDUE_PREFIX);
  check(
    part1Residue.length === 0,
    `PART 1 (below-min refusal) created collections: ${part1Residue.join(', ')} — the guard path must create ZERO collections`,
  );
  out(`[demo] guardrail-exit OK ${guard.reason} (CLI exit 2 with GUARD line, zero collections created)`);

  // ---------------------------------------------------------------------------
  // PART 2 — the five-setting machinery, driven on a snapshot that IS above MIN.
  // ---------------------------------------------------------------------------
  out(`[demo] part2 creating '${DEMO_SOURCE}' with ${SYNTH_COUNT} synthetic LCG points (> min=${MIN_POINTS})`);
  await client.createCollection(DEMO_SOURCE, { vectors: DEMO_VECTORS });
  try {
    const synth = syntheticPoints(SYNTH_COUNT);
    for (let i = 0; i < synth.length; i += UPSERT_BATCH) {
      const batch = synth.slice(i, i + UPSERT_BATCH);
      await client.upsert(DEMO_SOURCE, { points: batch }); // {points:[...]} envelope (MEM012)
    }

    // Capture through the SAME module path — the scroll must page 2010 points and match declared.
    const demoCap = await captureCollection(client, DEMO_SOURCE);
    check(
      demoCap.points.length === SYNTH_COUNT && Number(demoCap.info.points_count) === SYNTH_COUNT,
      `PART 2 captured ${demoCap.points.length} / declared ${demoCap.info.points_count} != ${SYNTH_COUNT}`,
    );
    const demoFp = computeFingerprint(demoCap.info, demoCap.points);
    out(formatFingerprintLine(demoFp));
    const demoGuard = evaluateGuardrail(demoFp.pointsCount);
    check(demoGuard.ok === true, `PART 2 guardrail unexpectedly below-min for points=${SYNTH_COUNT}`);
    out(`[demo] above-min-guard OK ${demoGuard.reason}`);

    // The base config is read from the LIVE server for the SOURCE collection — never a literal in
    // this file — so the merged per-setting config is provably derived from server config.
    const infoObj = demoCap.info && demoCap.info.config ? demoCap.info.config : (demoCap.info && demoCap.info.result ? demoCap.info.result.config : null);
    const baseVectorsConfig = infoObj && infoObj.params ? infoObj.params.vectors : null;
    check(!!baseVectorsConfig, `PART 2 getCollection for '${DEMO_SOURCE}' returned no params.vectors — cannot mirror the live config`);

    // A single merged config printed as evidence that turbo lands INSIDE the live named vector
    // (size/distance preserved verbatim) — computed by the module, not re-derived here.
    const bits4 = SETTINGS.indexOf('bits4') !== -1 ? 'bits4' : SETTINGS[1];
    const merged = buildMergedVectorsConfig(baseVectorsConfig, bits4);
    out(`[demo] merged-config sample (${bits4}): ${JSON.stringify(merged)} (base=${JSON.stringify(baseVectorsConfig)})`);

    // The five-setting measurement runs ENTIRELY inside the module: copies, batched verbatim
    // upsert, probe queries, exact-kNN ground truth, recall, deltas, cleanup.
    const expectedProbes = Math.min(BENCH_MAX_PROBES, SYNTH_COUNT);
    const rows = await runBenchmarkSettings(client, demoCap.points, baseVectorsConfig, { maxProbes: BENCH_MAX_PROBES });

    // Row completeness is the module's own guard — a missing row is a failure, not a short report.
    assertRowsCoverSettings(rows, SETTINGS);
    check(rows.length === SETTINGS.length, `PART 2 got ${rows.length} rows for ${SETTINGS.length} settings`);
    for (const row of rows) {
      check(Number.isFinite(row.recall) && row.recall >= 0 && row.recall <= 1, `row '${row.setting}' recall ${row.recall} outside [0,1]`);
      check(Number.isFinite(row.deltaRecall), `row '${row.setting}' has no numeric delta-recall-vs-none`);
      if (row.setting === 'none') {
        // The reference row's delta is exactly 0.00 — the other deltas are REPORTED, never asserted
        // non-zero (a quantization tier may truthfully tie the baseline on 8-dim toy data).
        check(row.deltaRecall === 0, `reference row 'none' delta is ${row.deltaRecall}, expected exactly 0`);
      }
      check(row.pointsCount === SYNTH_COUNT, `row '${row.setting}' points ${row.pointsCount} != ${SYNTH_COUNT}`);
      check(row.probes === expectedProbes, `row '${row.setting}' probes ${row.probes} != min(BENCH_MAX_PROBES=${BENCH_MAX_PROBES}, ${SYNTH_COUNT})`);
      check(typeof row.storage === 'string' && row.storage.length > 0, `row '${row.setting}' has no storage evidence (server bytes or 'theoretical' bytes)`);
      out(formatBenchRow(row));
      out(`[benchmark] placement setting=${row.setting} accepted=${row.acceptedPlacement}`);
    }
    out(`[demo] above-min-rows OK (${rows.length} settings measured, probes=${expectedProbes}, points=${SYNTH_COUNT})`);
  } finally {
    // This script owns the synthetic source's cleanup — the five benchmark copies are deleted in
    // the MODULE's finally, which already ran even when an assertion above threw.
    try {
      await client.deleteCollection(DEMO_SOURCE);
    } catch (err) {
      out(`[demo] cleanup warning: could not delete '${DEMO_SOURCE}': ${String(err && err.message || String(err))} — the residue check below will name it`);
    }
  }

  // Zero residue: NO disposable from this run remains (module finally + this finally both ran).
  // This is the module's own residue primitive — the shipped cleanup-test discipline.
  const residue = assertNoTestResidue(await client.getCollections(), RESIDUE_PREFIX);
  check(residue.length === 0, `zero-residue violated: ${residue.join(', ')}`);

  // Zero mutation: the project collection is byte-count-identical to PART 1's declared value.
  const sourceNow = await client.getCollection(config.collection);
  const nowPoints = Number(sourceNow && sourceNow.result ? sourceNow.result.points_count : sourceNow && sourceNow.points_count);
  check(
    nowPoints === declared,
    `source '${config.collection}' mutated: points_count=${nowPoints} != ${declared} (PART 1 declared)`,
  );
  out(`[demo] zero-residue+zero-mutation OK (source '${config.collection}' still ${declared} points, no gsd_test_* residue)`);
}

async function main() {
  try {
    await runDemo();
    out('[demo] pass');
  } catch (err) {
    // Loud: the reason string carries the full diagnosis (connection failures included — js-client-rest
    // wraps them as "Cannot reach <url>: ..."), non-zero exit, never a silent empty report.
    const reason = err instanceof Error && err.message ? err.message : String(err);
    out(`[demo] fail ${reason}`);
    process.exitCode = 1;
  }
}

main();
