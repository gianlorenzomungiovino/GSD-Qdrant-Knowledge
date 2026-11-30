'use strict';

/*
 * M001-S05 proof: the help-catalog contract of src/cli.js (D010 single-source-of-truth
 * registry → grouped full catalog, honest exit codes, self-healing unknown commands).
 *
 * Why this exists: the slice's proof contract ("registry entries match the implemented
 * command handlers (grep-assertable)") must be MECHANICAL, not eyeballed, and must run
 * against the REAL CLI process — same spawnSync discipline and exit-status accessor
 * pattern as test/chunk-adjacency-integration.test.js. This test asserts the whole
 * help surface end to end:
 *   1. `--help` prints the four group headers and one line per command, exit 0.
 *   2. `-h` is byte-identical stdout to `--help` (short-flag equivalence).
 *   3. registry commands ⇔ dispatcher commands in src/cli.js, 1:1, exactly the 7 known
 *      commands (the grep-assertable criterion).
 *   4. an unknown command prints 'Unknown command …' pointing to --help and exits 1 —
 *      WITHOUT any setup-side-effect markers (the old silent fall-through would have
 *      run setupProject() and emitted its success lines).
 *   5. `--version` still prints the version line and exits 0 (ordering regression guard
 *      on the new help intercept).
 *
 * No Qdrant import, no fixtures, no side effects: the help/version/unknown paths are
 * pure stdout. Nothing is written here.
 *
 * Run: node --test test/help-catalog-contract.test.js
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { join } = require('path');
const childProcess = require('node:child_process');

const CLI_ENTRY = join(__dirname, '..', 'src', 'cli.js');

// The four group titles and per-command description fragments, as the registry in
// src/cli.js must define them. Fragments (not whole blobs) are asserted per line —
// the plan requires per-command substring checks, not whole-catalog equality.
const EXPECTED_CATALOG = [
  { title: 'Setup and lifecycle', commands: [
    ['setup', 'Configure GSD integration for a project'],
    ['migrate', 'Remove old gsd-qdrant-knowledge/ install directories'],
    ['uninstall', 'Remove project artifacts: Qdrant points'],
  ]},
  { title: 'Indexing and search', commands: [
    ['sync', 'Re-index GSD project documents into the collection'],
    ['context', 'Build search context for a query'],
  ]},
  { title: 'Inspection', commands: [
    ['status', 'Show Qdrant collection stats'],
  ]},
  { title: 'Collections', commands: [
    ['delete', 'Delete a Qdrant collection'],
  ]},
];

// Exactly the commands the CLI dispatches (excluding the '--help'/'-h' intercept
// literals, which the [a-z]+ class cannot match).
const KNOWN_COMMANDS = ['setup', 'migrate', 'uninstall', 'sync', 'context', 'status', 'delete'];

// Success strings actually emitted by setupProject() in src/cli.js — the OLD
// silent fall-through for unknown commands ran setupProject() and would have
// printed one of these (or its banner) before failing. Absence proves the
// unknown branch never touches the setup path.
const SETUP_MARKERS = [
  '🚀 GSD-Qdrant-Knowledge — Project Setup',
  'Initial sync complete',
  'Setup complete.',
];

// Exit-status accessor for spawnSync results across Node versions: some builds
// expose the exit code as `status`, others as `exitCode` (never both here).
// Read whichever exists; undefined means the spawn itself failed (surface it,
// never fake a zero). Same pattern as test/chunk-adjacency-integration.test.js.
function spawnStatusOf(r) {
  if (typeof r.exitCode === 'number') return r.exitCode;
  if (typeof r.status === 'number') return r.status;
  return undefined;
}

function runCli(extraArgs) {
  const r = childProcess.spawnSync(process.execPath, [CLI_ENTRY].concat(extraArgs), { timeout: 30000 });
  if (r.error) assert.fail(`CLI spawn failed: ${r.error.code}: ${r.error.message}`);
  const code = spawnStatusOf(r);
  if (code === undefined) assert.fail('spawnSync produced no exit status — the spawn itself failed');
  return { code, out: String(r.stdout) };
}

function extractMatchSet(regex, text) {
  const found = new Set();
  let m = regex.exec(text);
  while (m) {
    found.add(m[1]);
    m = regex.exec(text);
  }
  return found;
}

// ---------------------------------------------------------------------------
// Case 1: --help prints the grouped full catalog (headers + per-command lines), exit 0.
// ---------------------------------------------------------------------------
nodeTest.test('help-exit0', async (t) => {
  const run = runCli(['--help']);
  assert.strictEqual(run.code, 0, 'gsd-qdrant-knowledge --help must exit 0');
  const lines = run.out.split('\n');

  for (const group of EXPECTED_CATALOG) {
    assert.ok(
      lines.some((l) => l.trim() === group.title),
      `group header '${group.title}' must be printed as its own line`,
    );
    for (const [cmd, descFragment] of group.commands) {
      const line = lines.find((l) => l.includes(descFragment));
      assert.ok(line, `a catalog line must carry the ${cmd} description fragment '${descFragment}'`);
      assert.ok(line.includes(cmd), `the ${cmd} catalog line must name the command before its description`);
    }
  }
});

// ---------------------------------------------------------------------------
// Case 2: -h is equivalent to --help (identical stdout, both exit 0).
// ---------------------------------------------------------------------------
nodeTest.test('short-flag-equivalence', async (t) => {
  const long = runCli(['--help']);
  const short = runCli(['-h']);
  assert.strictEqual(short.code, 0, '-h must also exit 0');
  assert.strictEqual(short.out.trim(), long.out.trim(), '-h stdout must be identical to --help stdout (trimmed)');
});

// ---------------------------------------------------------------------------
// Case 3: grep-assertable registry ⇔ dispatcher 1:1 consistency in src/cli.js.
// The help-intercept literals ('--help' / '-h') are excluded by the [a-z]+ class.
// ---------------------------------------------------------------------------
nodeTest.test('registry-vs-dispatchers-1to1', async (t) => {
  const srcText = fs.readFileSync(CLI_ENTRY, 'utf8');
  const dispatchers = extractMatchSet(/command === '([a-z]+)'/g, srcText);
  const registry = extractMatchSet(/cmd:\s*'([a-z]+)'/g, srcText);
  const expected = new Set(KNOWN_COMMANDS);

  assert.strictEqual(registry.size, KNOWN_COMMANDS.length, 'registry must cover exactly the 7 known commands');
  assert.deepStrictEqual(registry, expected, 'registry commands must be exactly the known command set');
  // Bidirectional set equality: every implemented dispatcher is documented AND
  // every registry entry has a real handler. Neither side may be a superset.
  assert.deepStrictEqual(dispatchers, registry, 'dispatcher commands and registry entries must agree 1:1');
});

// ---------------------------------------------------------------------------
// Case 4: unknown commands self-heal — they point to help and never run setup.
// ---------------------------------------------------------------------------
nodeTest.test('unknown-points-to-help', async (t) => {
  const run = runCli(['frobuz-unknown']);
  assert.strictEqual(run.code, 1, 'an unknown command must exit 1, not fall through to setup');
  assert.ok(run.out.includes('Unknown command'), 'must echo the unknown command verbatim');
  assert.ok(run.out.includes('--help'), 'must direct the user to --help for the full catalog');
  for (const marker of SETUP_MARKERS) {
    assert.ok(!run.out.includes(marker), `unknown-command stdout must NOT contain setup marker '${marker}' — setupProject() must never run`);
  }
});

// ---------------------------------------------------------------------------
// Case 5: --version is unchanged (regression guard on the intercept ordering).
// ---------------------------------------------------------------------------
nodeTest.test('version-unchanged', async (t) => {
  const run = runCli(['--version']);
  assert.strictEqual(run.code, 0, '--version must still exit 0 after the new help intercept');
  assert.ok(/gsd-qdrant-knowledge v\d/.test(run.out), 'must still print the version line');
});
