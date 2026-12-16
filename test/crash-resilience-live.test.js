'use strict';

/*
 * M005-S05-T1 proof (live): crash-resilience of the isolated lazy-sync child.
 *
 * Milestone success criterion: a sync child DELIBERATELY KILLED mid-flight must not
 * take down the MCP stdio session. This test drives the REAL serving process against
 * a disposable collection and kills the child with SIGKILL while it holds the
 * cross-process lock, then asserts:
 *
 *   (a) the session still serves — a subsequent tools/call JSON-RPC receives a
 *       well-formed response with the correlated id, zero CONNECTION_CLOSED on stderr,
 *       and every non-empty stdout line parses as JSON (strict framing);
 *   (b) the lock counts as RELEASED — the lock file may still exist (SIGKILL never
 *       runs the child's finally), but isSyncLockHeld logic (read pid,
 *       process.kill(pid, 0) throws for a dead pid) reports it not held;
 *   (c) _syncDelegatePending resets — behavioral proof: the next auto_retrieve (with
 *       a freshly appended delta) spawns a NEW child (lock held by a DIFFERENT pid)
 *       which completes the sync;
 *   (d) the collection ends updated — points_count > 0 after the second child, and
 *       the lock is released again (child's finally path).
 *
 * Pattern: follows test/isolated-sync-live.test.js / test/hot-path-live.test.js —
 * hard-fail if Qdrant is unreachable (never a silent skip), disposable
 * use-and-get collection gsd_test_s05_crash (R012: gsd_memory is NEVER touched —
 * the fixture project root is a tmpDir and COLLECTION_NAME is explicit), cleanup
 * guaranteed in finally (server kill, tmpDir removal, collection drop, best-effort
 * kill of any stuck detached child).
 *
 * The debounce scheduler (S03 createSyncTriggerScheduler) delays the trigger after
 * the last retrieval, so GSD_QDRANT_SYNC_DEBOUNCE_MS is set low (500ms) and
 * GSD_QDRANT_SYNC_BATCH_SIZE=1 keeps the child busy long enough to be killed
 * mid-flight (fixture: 24 files, embedded chunk-by-chunk).
 *
 * Run: node --test test/crash-resilience-live.test.js
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { QdrantClient } = require('@qdrant/js-client-rest');

const COLLECTION = 'gsd_test_s05_crash';
const DEFAULT_URL = 'http://localhost:6333';
const VECTOR_NAME = 'bge-m3-1024';
const VECTOR_DIM = 1024;
const MCP_ENTRY = path.join(__dirname, '..', 'src', 'gsd-qdrant-mcp', 'index.js');
// Repo convention (test/fixtures/mcp-template-resolve-hook.js): from a plain source
// checkout the real MCP entry point needs the --require module-resolution hook.
const RESOLVE_HOOK = path.join(__dirname, 'fixtures', 'mcp-template-resolve-hook.js');

const DEBOUNCE_MS = 500;       // short idle window so the child fires fast
const FIXTURE_FILES = 24;      // real delta big enough to keep the child busy
const LOCK_APPEAR_TIMEOUT_MS = 60000;   // debounce + spawn + lock write
const SYNC_POLL_TIMEOUT_MS = 120000;    // second child must complete the sync
const LOCK_RELEASE_TIMEOUT_MS = 90000; // under suite load the respawned child (batch size 1,
//                                      24 files) can still be mid-sync when the points>0 poll
//                                      breaks on an in-flight snapshot; 30s proved too tight
const HANDSHAKE_TIMEOUT_MS = 180000;    // first call builds the ONNX pipeline singleton

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function reachableUrl() {
  return process.env.QDRANT_URL || DEFAULT_URL;
}

// ─── Fixture project ──────────────────────────────────────────────────────────

function fixtureSource(name, salt) {
  const lines = [
    `// ${name} — M005 S05 crash-resilience fixture (${salt}).`,
    '// Standalone functions so chunking yields several indexable chunks.',
  ];
  for (let n = 0; n < 4; n += 1) {
    lines.push(`function ${name.replace(/\W/g, '')}_fn_${n}() {`);
    lines.push(`  const crashNeedle${n} = 's05-crash-${salt}-${n}';`);
    lines.push(`  const pad = '${'pad_value_'.repeat(20)}${n}';`);
    lines.push(`  return crashNeedle${n} + pad;`);
    lines.push('}');
  }
  return lines.join('\n') + '\n';
}

function buildFixtureProject() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-s05-crash-'));
  fs.mkdirSync(path.join(tmp, '.gsd'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  for (let i = 0; i < FIXTURE_FILES; i += 1) {
    const name = `fixture-${String(i).padStart(2, '0')}`;
    fs.writeFileSync(path.join(tmp, 'src', `${name}.js`), fixtureSource(name, `f${i}`), 'utf8');
  }
  return tmp;
}

// Real structural change (content append + mtime bump) so
// hasFileChangesSinceLastSync() sees a genuine delta even if the killed child had
// somehow already saved sync state.
function touchFixtureDelta(fixtureDir, n) {
  const f = path.join(fixtureDir, 'src', 'fixture-00.js');
  fs.appendFileSync(f, `\n// crash delta revision ${n} — appended after the SIGKILL.\n`, 'utf8');
}

// Replicate the template's isSyncLockHeld logic in-process: read the lock file,
// parse the pid, process.kill(pid, 0) throws for a dead pid ⇒ not held.
function lockHeldByLiveProcess(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const pid = Number(raw.trim());
    if (!Number.isFinite(pid)) return false;
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

// ─── Main live test ───────────────────────────────────────────────────────────

nodeTest.test(
  'live crash-resilience: SIGKILL on the sync child mid-flight keeps the MCP session alive, lock released, next retrieval respawns and syncs',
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

    const fixtureDir = buildFixtureProject();
    const lockPath = path.join(fixtureDir, '.gsd', '.qdrant-sync.lock');
    let proc = null;
    let testFinished = false; // true once the server may be torn down
    const rawStdoutLines = [];

    try {
      // (1) Disposable collection with the bge-m3-1024 named-vector config (MEM069).
      try { await client.deleteCollection(COLLECTION); } catch (_) { /* not there yet */ }
      await client.createCollection(COLLECTION, {
        vectors: { [VECTOR_NAME]: { size: VECTOR_DIM, distance: 'Cosine' } },
      });

      // (2) Spawn the REAL MCP server against the fixture project. Explicit env only
      // (COLLECTION_NAME + QDRANT_URL + sync knobs) on top of process.env so the
      // embedding model cache dir resolves for both server and detached child.
      proc = childProcess.spawn(
        process.execPath,
        ['--require', RESOLVE_HOOK, MCP_ENTRY, '--project', fixtureDir],
        {
          env: Object.assign({}, process.env, {
            COLLECTION_NAME: COLLECTION,
            QDRANT_URL: url,
            GSD_QDRANT_VERBOSE: '1',
            GSD_QDRANT_SYNC_DEBOUNCE_MS: String(DEBOUNCE_MS),
            GSD_QDRANT_SYNC_BATCH_SIZE: '1', // chunk-by-chunk: keeps the child busy
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let spawnErr = null;
      proc.on('error', (err) => { spawnErr = String(err && err.message ? err.message : err); });

      const stderrParts = [];
      proc.stderr.on('data', (chunk) => stderrParts.push(chunk.toString('utf8')));
      const lines = [];
      let stdoutClosedEarly = false;
      proc.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        rawStdoutLines.push(text);
        const parts = text.split('\n');
        for (let i = 0; i < parts.length - 1; i += 1) lines.push(parts[i]);
      });
      proc.stdout.on('close', () => { if (!testFinished) stdoutClosedEarly = true; });

      const readJsonLine = async (pred, timeoutMs, label) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          for (const raw of lines) {
            const trimmed = raw.trim();
            if (!trimmed || trimmed[0] !== '{') continue;
            let parsed;
            try { parsed = JSON.parse(trimmed); } catch (_) { continue; }
            if (pred(parsed)) return parsed;
          }
          await sleep(100);
        }
        if (proc) proc.kill('SIGTERM');
        assert.fail(
          `${label}: no matching JSON-RPC line within ${timeoutMs}ms. ` +
          `stderr: ${stderrParts.join('').slice(0, 800)}`,
        );
        throw new Error('unreachable');
      };

      // initialize → initialized notification
      proc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gsd-s05-crash-live', version: '1.0' } },
      }) + '\n');
      const init = await readJsonLine((m) => m.id === 1 && (m.result || m.error), HANDSHAKE_TIMEOUT_MS, 'initialize handshake');
      if (init.error) assert.fail(`MCP initialize returned an error: ${JSON.stringify(init.error)}`);
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      await sleep(500);

      // (3) First auto_retrieve — arms the debounced isolated-sync trigger and
      // builds the shared ONNX singleton in the serving process.
      proc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'auto_retrieve', arguments: { task: 'how does the sync child own the cross-process lock', limit: 3, includeContent: true } },
      }) + '\n');
      const first = await readJsonLine((m) => m.id === 2 && (m.result || m.error), HANDSHAKE_TIMEOUT_MS, 'auto_retrieve call 1 (pre-kill)');
      if (first.error) assert.fail(`auto_retrieve call 1 returned an error envelope: ${JSON.stringify(first.error)}`);
      t.diagnostic('pre-kill auto_retrieve served');

      // (4) Wait for the lock file: the child takes the lock BEFORE init()/sync work.
      const lockDeadline = Date.now() + LOCK_APPEAR_TIMEOUT_MS;
      let killedPid = null;
      while (Date.now() < lockDeadline && !fs.existsSync(lockPath)) {
        await sleep(200);
      }
      assert.ok(fs.existsSync(lockPath), `sync child never took the lock within ${LOCK_APPEAR_TIMEOUT_MS}ms (debounce=${DEBOUNCE_MS}ms). stderr tail: ${stderrParts.join('').slice(-2000)}`);
      killedPid = Number(String(fs.readFileSync(lockPath, 'utf8')).trim());
      assert.ok(Number.isFinite(killedPid) && killedPid > 0, `lock file must carry the child pid (got: ${killedPid})`);
      assert.notStrictEqual(killedPid, proc.pid, 'lock pid must be the detached CHILD, not the serving process');
      t.diagnostic(`sync child holding lock: pid=${killedPid} — sending SIGKILL mid-flight`);

      // SIGKILL mid-flight: the child's finally (lock release) NEVER runs.
      process.kill(killedPid, 'SIGKILL');

      // (5a) Session still serves: a post-kill tools/call gets a well-formed,
      // id-correlated response; server alive; zero CONNECTION_CLOSED; stdout strict.
      touchFixtureDelta(fixtureDir, 1); // real delta so the next trigger respawns a child
      proc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'auto_retrieve', arguments: { task: 'which guards prevent a double-spawn storm of the sync child', limit: 3, includeContent: true } },
      }) + '\n');
      const postKill = await readJsonLine((m) => m.id === 3 && (m.result || m.error), HANDSHAKE_TIMEOUT_MS, 'auto_retrieve call after SIGKILL');
      assert.strictEqual(proc.exitCode, null, `serving process died after the child kill (exitCode=${proc.exitCode})`);
      assert.strictEqual(stdoutClosedEarly, false, 'server stdout closed after the child kill — stdio session lost');
      if (postKill.error) assert.fail(`post-kill auto_retrieve returned an error envelope: ${JSON.stringify(postKill.error)}`);
      const textBlock = postKill.result && postKill.result.content && postKill.result.content[0];
      assert.ok(textBlock && textBlock.type === 'text', 'post-kill response must carry a text content block');
      JSON.parse(textBlock.text);
      t.diagnostic('post-kill auto_retrieve served — session alive');

      // (5b) Lock considered released: file may linger (SIGKILL) but the pid is dead.
      assert.strictEqual(
        lockHeldByLiveProcess(lockPath), false,
        'isSyncLockHeld logic must report the killed child\'s lock as NOT held (dead pid)',
      );
      const lockFileLingers = fs.existsSync(lockPath); // tolerated: stale pid, not a live holder
      t.diagnostic(`lock considered released (pid ${killedPid} dead; stale file lingering=${lockFileLingers})`);

      const stderrAfterKill1 = stderrParts.join('');
      assert.ok(!/CONNECTION_CLOSED/i.test(stderrAfterKill1), `stderr must not contain CONNECTION_CLOSED after the kill: ${stderrAfterKill1.slice(0, 600)}`);

      // (6) Behavioral proof that _syncDelegatePending reset: the second auto_retrieve
      // (delta appended above) spawns a NEW child — lock held by a DIFFERENT pid —
      // and that child completes the sync: points_count > 0 and lock released.
      const newPidDeadline = Date.now() + LOCK_APPEAR_TIMEOUT_MS;
      let newPid = null;
      while (Date.now() < newPidDeadline) {
        if (fs.existsSync(lockPath)) {
          const candidate = Number(String(fs.readFileSync(lockPath, 'utf8')).trim());
          if (Number.isFinite(candidate) && candidate > 0 && candidate !== killedPid && lockHeldByLiveProcess(lockPath)) {
            newPid = candidate;
            break;
          }
        }
        await sleep(200);
      }
      assert.ok(
        newPid !== null,
        `a NEW sync child must respawn after the kill (pending reset) — lock never showed a different live pid within ${LOCK_APPEAR_TIMEOUT_MS}ms. stderr tail: ${stderrParts.join('').slice(-2000)}`,
      );
      t.diagnostic(`new sync child respawned: pid=${newPid} (killed was ${killedPid})`);

      let points = 0;
      const syncDeadline = Date.now() + SYNC_POLL_TIMEOUT_MS;
      while (Date.now() < syncDeadline) {
        try {
          const c = await client.count(COLLECTION, { exact: true });
          // Defensive read (MEM074-style): newer schemas expose `count`; older used `points_count`.
          points = (typeof c.count === 'number' ? c.count : c.points_count) || 0;
        } catch (_) { points = 0; }
        if (points > 0) break;
        await sleep(2000);
      }
      assert.ok(
        points > 0,
        `respawned child must update the collection within ${SYNC_POLL_TIMEOUT_MS}ms (points_count=${points}, newPid=${newPid}). stderr tail: ${stderrParts.join('').slice(-3000)}`,
      );
      t.diagnostic(`collection updated by respawned child: points_count=${points}`);

      const lockGoneDeadline = Date.now() + LOCK_RELEASE_TIMEOUT_MS;
      while (Date.now() < lockGoneDeadline && fs.existsSync(lockPath)) {
        await sleep(500);
      }
      assert.ok(!fs.existsSync(lockPath), `cross-process lock must be released by the respawned child within ${LOCK_RELEASE_TIMEOUT_MS}ms (still present: ${lockPath}; points=${points}; stderr tail: ${stderrParts.join('').slice(-2000)})`);

      // Re-read AFTER the lock release: the points>0 poll above can break on an
      // in-flight snapshot (batch-size 1 upserts chunk-by-chunk); the lock release
      // proves sync finished, so the FINAL count must still be > 0.
      try {
        const c = await client.count(COLLECTION, { exact: true });
        points = (typeof c.count === 'number' ? c.count : c.points_count) || 0;
      } catch (_) { points = 0; }
      assert.ok(points > 0, `collection must remain updated after the child finished syncing (final points_count=${points})`);
      t.diagnostic(`final points_count after lock release: ${points}`);

      // Server STILL alive at the end + strict stdout framing for the whole session.
      assert.strictEqual(proc.exitCode, null, 'serving process must still be alive at test end');
      const stdoutAll = rawStdoutLines.join('');
      const nonEmptyLines = stdoutAll.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
      assert.ok(nonEmptyLines.length > 0, 'stdout must carry JSON-RPC frames');
      for (const l of nonEmptyLines) {
        assert.ok(l[0] === '{', `stdout line is not a JSON-RPC frame: ${l.slice(0, 120)}`);
        JSON.parse(l); // throws on malformed framing
      }
      const stderrAll = stderrParts.join('');
      assert.ok(!/CONNECTION_CLOSED/i.test(stderrAll), `stderr must not contain CONNECTION_CLOSED anywhere: ${stderrAll.slice(0, 600)}`);
      testFinished = true;
    } finally {
      testFinished = true;

      // Best-effort: kill a stuck detached child (it outlives the test by design).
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

      // R009/R012: collection + fixture removed ALWAYS; gsd_memory never touched.
      try { await client.deleteCollection(COLLECTION); } catch (_) { /* already gone */ }
      try { fs.rmSync(fixtureDir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    }
  },
);