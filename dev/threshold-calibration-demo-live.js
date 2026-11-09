'use strict';

/*
 * dev/threshold-calibration-demo-live.js — M003/S04 LIVE demo (S04-T3): the v2 threshold
 * calibration tool exercised end-to-end on the REAL project collection (localhost:6333,
 * resolved from THIS project's .mcp.json through the S01 resolver — a dead server exits
 * non-zero with an actionable message, never a silent empty report).
 *
 * Run: node dev/threshold-calibration-demo-live.js  (from the project root — zero arguments per D029/D033)
 *
 * The demo itself runs NO searches and creates NOTHING: every search happens inside the
 * spawned CLI children against the live collection read-only (queryGroups group_by 'source').
 *
 * PART A (the guardrail path — the honest outcome for today's real collection):
 *   getCollection() proves the project collection exists and capture its points_count
 *   BEFORE anything (taken from the live contract, never hardcoded); assert the startup
 *   collection set is exactly { the project collection } and the count is BELOW the tool's
 *   default min (imported DEFAULT_MIN_POINTS, not a literal). Spawn the zero-argument CLI
 *   `node dev/threshold-calibration.js --sensitivity` WITHOUT the override — assert exit
 *   code 2, '[calibration] GUARD below-min' present, NO CALIBRATION SCORE/GATES/BANDS lines
 *   emitted, and zero collections created → [demo] guardrail-exit OK.
 *
 * PART B (real-snapshot gray-band sensitivity via the D031 env override):
 *   Spawn the SAME zero-argument CLI with env QDRANT_MIN_POINTS set below the live
 *   points_count (override only — never a positional/collection argument) plus
 *   --sensitivity — assert exit 0. Assert the machine channel:
 *   [snapshot] collection=/points=/fingerprint lines present BEFORE any QUERY line;
 *   CALIBRATION GATES line consistent with the observed QUERY lines (fallback-retry
 *   fired@N == the count of 'fallback-retry yes' fields, never == zero); CALIBRATION
 *   BANDS + CALIBRATION SCORE present; among SENSITIVITY variant lines every line carries
 *   class-tagged adversarial-hits and at least TWO distinct values appear (the gray-band
 *   movement this slice exists to demonstrate); the total auto-query volume reported is
 *   within 30–50 → [demo] gray-band-movement OK.
 *
 * FINALLY (both parts, even if an assertion above threw):
 *   assert the project collection's points_count is unchanged from the BEFORE value and
 *   getCollections() contains no gsd_test_* and no collection added vs startup →
 *   [demo] zero-residue+zero-mutation OK, then [demo] pass.
 *   Residue from a PREVIOUS crashed run is swept at startup (any gsd_test_* prefix) so the
 *   residue assertion is trustworthy; cleanup is finally-guarded — this demo owns no
 *   disposable, but the startup sweep is warning-tolerant and the final block runs on
 *   every path.
 *
 * Exit 0 only if every assertion held; prints [demo] fail <reason> lines otherwise — the
 * reason IS the diagnosis, so nobody re-derives it from an exit code.
 */

const { resolveProjectConfig } = require('./mcp-config-resolver.js');
const { QdrantClient } = require('@qdrant/js-client-rest');
const { spawnSync } = require('node:child_process'); // spawnSync, NOT execSync: execSync THROWS on the guardrail's planned exit 2; spawnSync reads it as a value (same contract as the S03 live demo, MEM013-safe)
const path = require('node:path');

// The calibration module — the demo asserts the CLI's machine channel and imports its
// constants (DEFAULT_MIN_POINTS, AUTO_QUERY_MIN, AUTO_QUERY_TOTAL) so no threshold/guardrail
// number is hardcoded here. It duplicates NO calibration logic.
const { DEFAULT_MIN_POINTS, AUTO_QUERY_MIN, AUTO_QUERY_TOTAL } = require('./threshold-calibration.js');

const RESIDUE_PREFIX = 'gsd_test_'; // the startup sweep + final assertion cover every disposable prefix this family owns
const CLI_PATH = path.join('dev', 'threshold-calibration.js'); // spawned relative to the project root
// This file lives in dev/, so ONE dirname of its own directory IS the project root — the
// cwd the child runs in, where the resolver reads ./.mcp.json (D029).
const CLI_PROJECT_ROOT = path.dirname(path.resolve(__dirname));
const CLI_ABS_PATH = path.join(CLI_PROJECT_ROOT, CLI_PATH);

function out(line) {
  process.stdout.write(`${line}\n`);
}

// One failing check aborts with a loud [demo] fail <reason> — the reason IS the diagnosis.
function check(condition, reason) {
  if (!condition) throw new Error(`assertion failed: ${reason}`);
}

// Normalize the getCollections shape (MEM012: v1.19 returns { collections: [{name}] }, never a
// bare name array, and collectionList does not exist). Both shapes handled so no assertion here
// depends on the exact client envelope.
async function collectionNames(client) {
  const raw = await client.getCollections();
  const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.collections) ? raw.collections : [];
  return list.map((entry) => (entry && typeof entry !== 'string' && entry.name) ? String(entry.name) : String(entry));
}

function pointsOf(info) {
  const src = info && info.result ? info.result : info;
  return Number(src && src.points_count);
}

// Sweep a PREVIOUS crashed run's residue BEFORE starting: this run's finally cannot clean up
// an older interrupted process, and without the sweep the residue assertion would be a lie.
async function sweepPriorResidue(client) {
  for (const name of await collectionNames(client)) {
    if (!name.startsWith(RESIDUE_PREFIX)) continue;
    out(`[demo] sweeping residue '${name}' from a previous crashed run`);
    try {
      await client.deleteCollection(name);
    } catch (err) {
      out(`[demo] cleanup warning: could not delete '${name}': ${String(err && err.message || String(err))}`);
    }
  }
}

// Spawn the zero-argument CLI from the project root; return { exit, stdout, stderr }.
// Overrides: an env value of undefined OMITS the variable (Node's spawn env contract), so
// PART A's { QDRANT_MIN_POINTS: undefined } proves the DEFAULT guardrail path.
// GOTCHA (node v22.23.2): the spawnSync result's exit code is `status` — `code`/`exitCode`
// are undefined there — so all three names are read defensively.
function spawnCli(envOverrides) {
  const childEnv = Object.assign({}, process.env, envOverrides || {});
  const child = spawnSync(process.execPath, [CLI_ABS_PATH, '--sensitivity'], { cwd: CLI_PROJECT_ROOT, env: childEnv });
  const exit = child.status !== undefined && child.status !== null
    ? child.status
    : (child.code !== undefined && child.code !== null ? child.code : child.exitCode);
  const stdout = String(child.stdout || '');
  const stderr = String(child.stderr || '');
  if (stdout) process.stdout.write(stdout.replace(/^/gm, '[child] ')); // verbatim, prefixed so the child's report never masques as this demo's
  if (stderr) process.stdout.write(stderr.replace(/^/gm, '[child] '));
  if (child.error) {
    // A spawn-level failure (ENOENT, EPERM…) has no exit status at all — report it, never mask it.
    out(`[demo] spawn error: ${String(child.error && child.error.code || child.error)} while running ${CLI_ABS_PATH}`);
  }
  return { exit, stdout, stderr };
}

async function runDemo() {
  const config = await resolveProjectConfig(); // async; shape { url, collection, declared } (D029)
  const client = new QdrantClient({ url: config.url }); // OBJECT form only (MEM012)

  // BEFORE anything: the live contract, not a hardcoded number.
  const startupNames = await collectionNames(client);
  await sweepPriorResidue(client);

  let primaryError = null;
  let beforePoints = NaN;
  try {
    const startupAfterSweep = await collectionNames(client);
    check(
      startupAfterSweep.length === 1 && startupAfterSweep[0] === config.collection,
      `expected exactly one live collection '${config.collection}' (only residue should have been swept), got [${startupAfterSweep.join(', ')}]`,
    );

    const info = await client.getCollection(config.collection);
    check(info && pointsOf(info) > 0, `getCollection('${config.collection}') returned no usable points_count — the project collection must exist for this demo`);
    beforePoints = pointsOf(info);
    out(`[demo] before: '${config.collection}' points=${beforePoints} (${config.url})`);
    // The PART A guardrail case needs the real count BELOW the tool's default min — the
    // imported constant is the contract, never a literal 2000 or a hardcoded 287.
    check(
      beforePoints < DEFAULT_MIN_POINTS,
      `PART A expects points=${beforePoints} < default min=${DEFAULT_MIN_POINTS} so the zero-argument CLI refuses; got above-min — the guardrail path cannot be demonstrated`,
    );

    // ---------------------------------------------------------------------
    // PART A — guardrail refusal at the DEFAULT min: no override, --sensitivity.
    // ---------------------------------------------------------------------
    out(`[demo] partA spawning zero-argument CLI: node ${CLI_PATH} --sensitivity (expected exit 2 = guardrail refusal)`);
    const partA = spawnCli({ QDRANT_MIN_POINTS: undefined }); // undefined OMITS the env var → default min
    check(partA.exit === 2, `PART A CLI exited ${partA.exit}, expected 2 (guardrail refusal) — stderr: ${partA.stderr.slice(0, 200) || partA.stdout.slice(-200) || 'none'}`);
    check(partA.stdout.includes('[calibration] GUARD below-min'), `PART A CLI exited 2 but printed no '[calibration] GUARD below-min' line — the refusal is not greppable`);
    check(!partA.stdout.includes('CALIBRATION SCORE'), 'PART A (below-min refusal) printed a CALIBRATION SCORE line — the guard path must claim no quality');
    check(!partA.stdout.includes('CALIBRATION GATES'), 'PART A (below-min refusal) printed a CALIBRATION GATES line — the guard path must run zero searches');
    check(!partA.stdout.includes('CALIBRATION BANDS'), 'PART A (below-min refusal) printed a CALIBRATION BANDS line — the guard path must run zero searches');
    const partANames = await collectionNames(client);
    const partAAdded = partANames.filter((n) => !startupAfterSweep.includes(n));
    check(partAAdded.length === 0, `PART A (below-min refusal) created collections: ${partAAdded.join(', ')} — the guard path must touch the server zero times`);
    out('[demo] guardrail-exit OK (CLI exit 2 with GUARD line, no score/gates/bands emitted, zero collections created)');

    // ---------------------------------------------------------------------
    // PART B — real-snapshot sensitivity with the env override BELOW the live count.
    // ---------------------------------------------------------------------
    const override = String(beforePoints - 1);
    out(`[demo] partB spawning zero-argument CLI with QDRANT_MIN_POINTS=${override} --sensitivity (expected exit 0 = measured run)`);
    const partB = spawnCli({ QDRANT_MIN_POINTS: override });
    check(partB.exit === 0, `PART B CLI exited ${partB.exit}, expected 0 (measured) — stderr: ${partB.stderr.slice(0, 200) || partB.stdout.slice(-200) || 'none'}`);

    const lines = partB.stdout.split('\n');
    // Snapshot channel BEFORE any query line.
    const snapshotCollection = lines.findIndex((l) => /^\[snapshot\] collection=/.test(l));
    const snapshotPoints = lines.findIndex((l) => /^\[snapshot\] points=/.test(l));
    const snapshotFingerprint = lines.findIndex((l) => /^\[snapshot\] fingerprint /.test(l));
    const firstQuery = lines.findIndex((l) => /^QUERY \d+ \| /.test(l));
    check(snapshotCollection !== -1, 'PART B printed no "[snapshot] collection=" line');
    check(snapshotPoints !== -1, 'PART B printed no "[snapshot] points=" line');
    check(snapshotFingerprint !== -1, 'PART B printed no "[snapshot] fingerprint ..." line');
    check(firstQuery !== -1, 'PART B printed no QUERY lines — the pipeline replica never ran');
    check(
      snapshotCollection < firstQuery && snapshotPoints < firstQuery && snapshotFingerprint < firstQuery,
      `PART B emitted the snapshot channel AFTER the first QUERY line (snapshot idx ${snapshotCollection}/${snapshotPoints}/${snapshotFingerprint} vs first query ${firstQuery}) — the capture channel must precede every query`,
    );
    const snapshotPointsLine = lines[snapshotPoints];
    check(snapshotPointsLine === `[snapshot] points=${beforePoints}`, `PART B [snapshot] points line disagrees with the live BEFORE count: '${snapshotPointsLine}' vs points=${beforePoints}`);

    // QUERY lines + gate consistency (fallback-retry declaration must match per-query fields).
    const queryRe = /^QUERY (\d+) \| class=(\w+) \| expected=(\S+) \| raw (\d+) \| primary-pass (\d+) \| fallback-retry (yes|no) \|/;
    const queryRows = [];
    for (const line of lines) {
      const m = line.match(queryRe);
      if (m) queryRows.push({ index: Number(m[1]), class: m[2], primaryPass: Number(m[3]), fallback: m[4] });
    }
    check(queryRows.length >= AUTO_QUERY_MIN && queryRows.length <= AUTO_QUERY_TOTAL, `PART B reported ${queryRows.length} auto-queries outside the [${AUTO_QUERY_MIN}, ${AUTO_QUERY_TOTAL}] budget`);

    const gatesLine = lines.find((l) => l.startsWith('CALIBRATION GATES'));
    check(!!gatesLine, 'PART B printed no CALIBRATION GATES line');
    const fallbackDeclared = /fallback-retry fired@(\d+)/.exec(gatesLine);
    const fallbackCount = queryRows.filter((r) => r.fallback === 'yes').length;
    const declaredFallback = fallbackDeclared ? Number(fallbackDeclared[1]) : 0;
    check(
      declaredFallback === fallbackCount,
      `CALIBRATION GATES fallback-retry=${fallbackDeclared ? fallbackDeclared[0] : 'never'} disagrees with observed QUERY lines (${fallbackCount} 'fallback-retry yes' fields)`,
    );

    check(lines.some((l) => l.startsWith('CALIBRATION BANDS')), 'PART B printed no CALIBRATION BANDS line');
    const scoreLine = lines.find((l) => l.startsWith('CALIBRATION SCORE'));
    check(!!scoreLine, 'PART B printed no CALIBRATION SCORE line');
    const scoreMatch = /CALIBRATION SCORE: [\d.]+ \((\d+)\/(\d+)\)/.exec(scoreLine);
    check(scoreMatch && Number(scoreMatch[2]) === queryRows.length, `CALIBRATION SCORE denominator '${scoreLine}' disagrees with ${queryRows.length} observed QUERY lines`);

    // Sensitivity channel: every variant line class-tagged; at least TWO distinct adversarial-hits.
    const sensRe = /^SENSITIVITY (\S+) \| score ([\d.]+) \| adversarial-hits (\d+)$/;
    const variantLines = lines.filter((l) => l.startsWith('SENSITIVITY ') && !l.startsWith('SENSITIVITY PROOF'));
    const sensRows = [];
    for (const line of variantLines) {
      const m = line.match(sensRe);
      if (m) sensRows.push({ label: m[1], adversarialHits: Number(m[3]) });
    }
    check(
      sensRows.length === variantLines.length,
      `${variantLines.length - sensRows.length} SENSITIVITY variant line(s) lacked the class-tagged 'adversarial-hits' field (parsed ${sensRows.length} of ${variantLines.length}) — every variant must report adversarial-class hits`,
    );
    check(sensRows.length >= 2, `PART B printed ${sensRows.length} SENSITIVITY variant lines — the sweep must report at least two variants`);
    const distinctAdv = new Set(sensRows.map((r) => r.adversarialHits));
    check(
      distinctAdv.size >= 2,
      `every SENSITIVITY variant scored the adversarial class identically (${[...distinctAdv].join(',')}) — no gray-band movement observed; the tool would have refused via the proof, but the demo asserts the movement directly`,
    );
    check(lines.some((l) => l.startsWith('SENSITIVITY PROOF')), 'PART B exit 0 but printed no SENSITIVITY PROOF line');
    out(`[demo] gray-band-movement OK (${sensRows.length} variants, adversarial-hits values [${[...distinctAdv].sort((a, b) => a - b).join(', ')}]; auto-queries ${queryRows.length} in [${AUTO_QUERY_MIN}, ${AUTO_QUERY_TOTAL}]; gates '${gatesLine.slice('CALIBRATION GATES '.length)}')`);
  } catch (err) {
    primaryError = err instanceof Error ? err : new Error(String(err));
  }

  // FINALLY (both parts): zero residue + zero mutation on EVERY path, even if an assertion
  // above threw — the diagnosis names the residue/mutation violation independently.
  const finalNames = await collectionNames(client);
  const residue = finalNames.filter((n) => n.startsWith(RESIDUE_PREFIX));
  const added = finalNames.filter((n) => !startupNames.includes(n));
  const nowInfo = await client.getCollection(config.collection);
  const nowPoints = pointsOf(nowInfo);
  const mutationOk = !Number.isNaN(beforePoints) && nowPoints === beforePoints;

  if (primaryError) {
    if (residue.length === 0 && added.length === 0 && mutationOk) {
      out(`[demo] zero-residue+zero-mutation OK (source '${config.collection}' still ${nowPoints} points, no gsd_test_* residue) — despite the primary failure above`);
    }
    throw primaryError; // the primary failure IS the diagnosis; final checks already logged
  }
  check(residue.length === 0, `zero-residue violated: ${residue.join(', ')}`);
  check(added.length === 0, `collections added vs startup: ${added.join(', ')}`);
  check(mutationOk, `source '${config.collection}' mutated: points_count=${nowPoints} != ${beforePoints} (BEFORE value)`);
  out(`[demo] zero-residue+zero-mutation OK (source '${config.collection}' still ${nowPoints} points, no gsd_test_* residue, no collection added vs startup)`);
}

async function main() {
  try {
    await runDemo();
    out('[demo] pass');
  } catch (err) {
    // Loud: the reason string carries the full diagnosis (connection failures included —
    // js-client-rest wraps them as "Cannot reach <url>: ..."), non-zero exit, never a silent
    // empty report.
    const reason = err instanceof Error && err.message ? err.message : String(err);
    out(`[demo] fail ${reason}`);
    process.exitCode = 1;
  }
}

main();
