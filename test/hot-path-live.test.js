'use strict';

/*
 * M005-S03-T3 proof (live): the MCP hot path is LEAN — the ONNX embedding pipeline
 * singleton is initialized EXACTLY ONCE per serving process (calls 2+ pay no
 * per-call init()), and the isolated sync trigger is DEBOUNCED so a burst of
 * auto_retrieve calls spawns NO sync child during the idle window; at most ONE
 * child fires after the window goes idle.
 *
 * What this integration test does:
 *   1. Creates the disposable collection `gsd_test_s03_hotpath` on a LIVE Qdrant
 *      (default http://localhost:6333, env QDRANT_URL) and a temp project dir
 *      (os.tmpdir, NO .mcp.json). A fixture source file is written AFTER the
 *      spawn so the debounced child sees a real delta.
 *   2. Spawns the REAL MCP server (node src/gsd-qdrant-mcp/index.js --project
 *      <tmpDir>) with GSD_QDRANT_VERBOSE=1 and GSD_QDRANT_SYNC_DEBOUNCE_MS=4000
 *      (short window for the test), stdio pipes, and drives newline-delimited
 *      JSON-RPC by hand: initialize → notifications/initialized → 3 tools/call
 *      auto_retrieve writes sent back-to-back (burst inside the debounce window).
 *      Non-JSON stdout lines are the pre-existing console.log noise (their
 *      migration to stderr is S04, out of scope) and are ignored by the parser.
 *   3. Hard assertions:
 *      - all 3 responses received (zero CONNECTION_CLOSED, zero framing errors,
 *        server still alive after every call);
 *      - the '[shared-sync] pipeline singleton initialized' marker appears
 *        EXACTLY ONCE on total stderr (no per-call init on calls 2+);
 *      - NO '[sync-child]' marker in stderr at the moment the 3rd response is
 *        received (measured before the idle window can expire — coalescing proof);
 *      - after the burst, polling stderr (up to SYNC_POLL_TIMEOUT_MS): the sync
 *        child marker '[sync-child] done:' appears AFTER the window (child fired
 *        post-idle) and the collection ends with points_count > 0 (delta absorbed).
 *   4. finally: kill the server, best-effort kill of a stuck detached child via
 *      the lock pid, deleteCollection + temp dir removal ALWAYS (R009/R012).
 *
 * Repo convention (test/isolated-sync-live.test.js): if Qdrant is unreachable the
 * test HARD-FAILS with a clear message — never a silent skip.
 *
 * Marker note: the task plan names the child marker '[qdrant-sync-child]'; the
 * actual marker emitted by src/gsd-qdrant-sync-child.js (S02, D049) is
 * '[sync-child]' — the plan name is treated as stale context and this test
 * asserts against the real marker.
 *
 * Run: node --test test/hot-path-live.test.js
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { QdrantClient } = require('@qdrant/js-client-rest');

const COLLECTION = 'gsd_test_s03_hotpath';
const DEFAULT_URL = 'http://localhost:6333';
const VECTOR_NAME = 'bge-m3-1024';
const VECTOR_DIM = 1024;
const MCP_ENTRY = path.join(__dirname, '..', 'src', 'gsd-qdrant-mcp', 'index.js');
// Repo convention (test/isolated-sync-live.test.js): from a plain source checkout
// the real MCP entry point must be spawned with the module-resolution hook.
const RESOLVE_HOOK = path.join(__dirname, 'fixtures', 'mcp-template-resolve-hook.js');

const DEBOUNCE_MS = 4000; // short idle window so the post-burst child fires fast
const BURST_CALLS = 3;
const CHILD_POLL_TIMEOUT_MS = 120000; // child pays its OWN ONNX init() — S01 uses 120 s
const SINGLETON_MARKER = '[shared-sync] pipeline singleton initialized';
const CHILD_MARKER_RE = /\[sync-child\]/;
const CHILD_DONE_RE = /\[sync-child\] done:/;

const BURST_TASKS = [
  'how does the debounced sync trigger coalesce a burst of auto_retrieve calls',
  'where is the pipeline singleton memoized for the mcp hot path',
  'which env var sets the sync debounce idle window',
];

function reachableUrl() {
  return process.env.QDRANT_URL || DEFAULT_URL;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Fixture project (temp dir, written AFTER the spawn = real delta) ─────────

function fixtureSource(salt) {
  const lines = [
    `// hot-path fixture (${salt}) — M005 S03 debounce proof fixture.`,
    '// Standalone functions so chunking yields several indexable chunks.',
  ];
  for (let n = 0; n < 4; n += 1) {
    lines.push(`function hotpath_fn_${n}() {`);
    lines.push(`  const debounceNeedle${n} = 's03-hotpath-${salt}-${n}';`);
    lines.push(`  const pad = '${'pad_value_'.repeat(20)}${n}';`);
    lines.push(`  return debounceNeedle${n} + pad;`);
    lines.push('}');
  }
  return lines.join('\n') + '\n';
}

// ─── Main live test ───────────────────────────────────────────────────────────

nodeTest.test(
  'live hot-path: singleton initialized exactly once over a burst, no sync child during the debounce window, child fires after idle',
  { timeout: 600000 },
  async (t) => {
    const url = reachableUrl();
    const client = new QdrantClient({ url });

    // (0) Reachability probe — HARD FAIL, never a silent skip (repo convention).
    try {
      await client.getCollections();
    } catch (err) {
      assert.fail(
        `Qdrant server unreachable at ${url}: ${err && err.message ? err.message : err}. ` +
        'This integration test requires a LIVE Qdrant (start it or set QDRANT_URL) — it never silently skips.',
      );
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-s03-hotpath-'));
    fs.mkdirSync(path.join(tmpDir, '.gsd'), { recursive: true }); // STATE_FILE/lock dir
    const lockPath = path.join(tmpDir, '.gsd', '.qdrant-sync.lock');
    let proc = null;

    try {
      // (1) Disposable collection with the bge-m3-1024 named-vector config (MEM069).
      try { await client.deleteCollection(COLLECTION); } catch (_) { /* not there yet */ }
      await client.createCollection(COLLECTION, {
        vectors: { [VECTOR_NAME]: { size: VECTOR_DIM, distance: 'Cosine' } },
      });

      // (2) Spawn the REAL MCP server against the temp project. Explicit env only
      // (COLLECTION_NAME + QDRANT_URL + VERBOSE + short debounce) on top of
      // process.env so the embedding model cache dir resolves for server + child.
      proc = childProcess.spawn(
        process.execPath,
        ['--require', RESOLVE_HOOK, MCP_ENTRY, '--project', tmpDir],
        {
          env: Object.assign({}, process.env, {
            COLLECTION_NAME: COLLECTION,
            QDRANT_URL: url,
            GSD_QDRANT_VERBOSE: '1',
            GSD_QDRANT_SYNC_DEBOUNCE_MS: String(DEBOUNCE_MS),
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let spawnErr = null;
      proc.on('error', (err) => { spawnErr = String(err && err.message ? err.message : err); });

      // Fixture source written AFTER the spawn: a genuine delta for the child sync.
      fs.writeFileSync(path.join(tmpDir, 'hotpath-fixture.js'), fixtureSource('alpha'), 'utf8');

      const stderrParts = [];
      proc.stderr.on('data', (chunk) => stderrParts.push(chunk.toString('utf8')));
      const lines = [];
      let stdoutClosedEarly = false;
      proc.stdout.on('data', (chunk) => {
        const parts = chunk.toString('utf8').split('\n');
        for (let i = 0; i < parts.length - 1; i += 1) lines.push(parts[i]);
      });
      proc.stdout.on('close', () => { stdoutClosedEarly = true; });

      const readJsonLine = async (pred, timeoutMs, label) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          for (const raw of lines) {
            const trimmed = raw.trim();
            if (!trimmed || trimmed[0] !== '{') continue; // non-JSON console noise (S04 territory)
            let parsed;
            try { parsed = JSON.parse(trimmed); } catch (_) { continue; }
            if (pred(parsed)) return parsed;
          }
          await sleep(100);
        }
        if (proc) proc.kill('SIGTERM');
        assert.fail(
          `${label}: no matching JSON-RPC line within ${timeoutMs}ms. ` +
          `stdout noise: ${lines.join(' | ').slice(0, 500)} stderr: ${stderrParts.join('').slice(0, 500)}`,
        );
        throw new Error('unreachable');
      };

      // initialize → initialized notification
      proc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gsd-s03-hotpath-live', version: '1.0' } },
      }) + '\n');
      const init = await readJsonLine((m) => m.id === 1 && (m.result || m.error), 180000, 'initialize handshake');
      if (init.error) assert.fail(`MCP initialize returned an error: ${JSON.stringify(init.error)}`);
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      await sleep(300);

      // (3) Burst: 3 auto_retrieve writes sent back-to-back WITHOUT waiting between
      // them (all three queue inside the debounce window), then read the responses.
      // Call 1 pays the singleton init() (ONNX load); calls 2+ share the memoized
      // promise — that is the exact behaviour under proof.
      const burstStart = Date.now();
      for (let i = 0; i < BURST_CALLS; i += 1) {
        proc.stdin.write(JSON.stringify({
          jsonrpc: '2.0', id: 2 + i, method: 'tools/call',
          params: { name: 'auto_retrieve', arguments: { task: BURST_TASKS[i], limit: 3, includeContent: true } },
        }) + '\n');
      }

      const latencies = [];
      let stderrAtThirdResponse = null;
      for (let i = 0; i < BURST_CALLS; i += 1) {
        const resp = await readJsonLine((m) => m.id === 2 + i && (m.result || m.error), 240000, `auto_retrieve call ${i + 1}`);
        latencies.push(Date.now() - burstStart);
        if (resp.error) assert.fail(`auto_retrieve call ${i + 1} returned an error envelope: ${JSON.stringify(resp.error)}`);
        const textBlock = resp.result && resp.result.content && resp.result.content[0];
        assert.ok(textBlock && textBlock.type === 'text', `call ${i + 1}: response must carry a text content block`);
        JSON.parse(textBlock.text); // payload must be valid JSON
        assert.strictEqual(proc.exitCode, null, `server died during call ${i + 1} (exitCode=${proc.exitCode})`);
        if (i === BURST_CALLS - 1) {
          // Snapshot stderr AT the moment the burst completes — still inside the
          // debounce window (the timer (re-)armed by the last response needs
          // DEBOUNCE_MS before any child can fire).
          stderrAtThirdResponse = stderrParts.join('');
        }
        t.diagnostic(`auto_retrieve call ${i + 1} cumulative=${latencies[i]}ms`);
      }

      // (4) Hard assertions ON the burst.
      if (spawnErr) assert.fail(`spawn of the MCP server failed: ${spawnErr}`);
      assert.strictEqual(stdoutClosedEarly, false, 'server stdout closed early — stdio session lost');
      assert.strictEqual(proc.exitCode, null, `serving process must stay alive through the burst (exitCode=${proc.exitCode})`);
      const stderrDuringBurst = stderrAtThirdResponse;
      assert.ok(
        !CHILD_MARKER_RE.test(stderrDuringBurst),
        `no sync child may spawn during the debounce window: found a [sync-child] marker at the 3rd response. stderr: ${stderrDuringBurst.slice(0, 800)}`,
      );
      const singletonCount = (stderrDuringBurst.match(new RegExp(SINGLETON_MARKER.replace(/[.[\]]/g, (c) => '\\' + c), 'g')) || []).length;
      assert.strictEqual(
        singletonCount, 1,
        `the singleton-init marker must appear EXACTLY ONCE over the ${BURST_CALLS}-call burst (found ${singletonCount} — per-call init regression). stderr: ${stderrDuringBurst.slice(0, 800)}`,
      );
      assert.ok(!/CONNECTION_CLOSED/i.test(stderrDuringBurst), `stderr must not contain CONNECTION_CLOSED: ${stderrDuringBurst.slice(0, 500)}`);
      t.diagnostic(`burst complete: ${BURST_CALLS} responses, singleton marker x1, zero [sync-child] markers inside the ${DEBOUNCE_MS}ms window`);

      // (5) Poll stderr PAST the idle window: the child must fire after the window
      // (at most once) and the collection must end with points_count > 0.
      let childFiredAt = null;
      let childDoneAt = null;
      const deadline = Date.now() + CHILD_POLL_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const all = stderrParts.join('');
        if (childFiredAt === null && CHILD_MARKER_RE.test(all)) childFiredAt = Date.now() - burstStart;
        if (childDoneAt === null && CHILD_DONE_RE.test(all)) childDoneAt = Date.now() - burstStart;
        if (childDoneAt !== null) break;
        await sleep(1000);
      }
      assert.ok(
        childFiredAt !== null,
        `the sync child must fire after the idle window (no [sync-child] marker within ${CHILD_POLL_TIMEOUT_MS}ms). stderr tail: ${stderrParts.join('').slice(-2000)}`,
      );
      assert.ok(
        childDoneAt !== null,
        `the sync child must COMPLETE after the idle window (done marker missing; fired marker only). stderr tail: ${stderrParts.join('').slice(-2000)}`,
      );
      assert.ok(
        childFiredAt >= DEBOUNCE_MS,
        `the child must fire AFTER the ${DEBOUNCE_MS}ms debounce window (fired ${childFiredAt}ms after burst start)`,
      );
      t.diagnostic(`child fired ${childFiredAt}ms after burst start, done ${childDoneAt}ms (window=${DEBOUNCE_MS}ms)`);

      // Delta absorbed: the collection now holds points (the fixture written post-spawn).
      let points = 0;
      try {
        const c = await client.count(COLLECTION, { exact: true });
        points = (typeof c.count === 'number' ? c.count : c.points_count) || 0;
      } catch (_) { points = 0; }
      assert.ok(points > 0, `collection must have absorbed the post-spawn delta (points_count=${points})`);
      t.diagnostic(`collection updated by child: points_count=${points}`);

      // Server STILL alive after the debounced child sync — hot path stays flat.
      assert.strictEqual(proc.exitCode, null, 'serving process must still be alive after the child sync completed');
    } finally {
      // Best-effort: kill a stuck detached sync child (it outlives the test by design).
      try {
        if (fs.existsSync(lockPath)) {
          const holderPid = Number(String(fs.readFileSync(lockPath, 'utf8')).trim());
          if (Number.isFinite(holderPid) && holderPid > 0) {
            try { process.kill(holderPid, 'SIGTERM'); } catch (_) { /* already gone */ }
          }
        }
      } catch (_) { /* fixture may already be gone */ }

      if (proc && proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGTERM');
        await sleep(500);
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      }

      // R009/R012: disposable collection + temp dir removed ALWAYS.
      try { await client.deleteCollection(COLLECTION); } catch (_) { /* already gone */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    }
  },
);