// S04/T2 — Stdout framing contract: the MCP serving process's stdout is
// EXCLUSIVELY newline-delimited JSON-RPC, even with GSD_QDRANT_VERBOSE=1.
//
// Before S04, several serving diagnostics used console.log on stdout — every
// one of them corrupted the JSON-RPC transport. T1 migrated them to stderr.
// This live probe proves the criterion end-to-end with the REAL server:
//
//   1. HARD-FAIL reachability probe (never a silent skip — repo convention);
//      plus an R012 guard: the default collection (gsd_memory) must already
//      exist, so the serving init() never creates/recreates a real collection.
//      The whole session is read-only against the live state: a temp project
//      (no .mcp.json, empty source tree) drives list_projects + auto_retrieve.
//   2. Spawn 'node src/gsd-qdrant-mcp/index.js --project <tmpDir>' with
//      GSD_QDRANT_VERBOSE=1 (the gate that USED to inject noise on stdout).
//   3. Newline-delimited JSON-RPC session: initialize → initialized →
//      tools/list → tools/call list_projects → tools/call auto_retrieve.
//   4. Assert: EVERY non-empty stdout line is valid JSON with jsonrpc ===
//      '2.0'; responses for every request id arrive in send order; the server
//      stays alive after each response (no framing loss / CONNECTION_CLOSED).
//   5. Negative stderr assertions: verbose markers ('[qdrant]' / '[cache]' /
//      '[shared-sync]') DO appear on stderr, and NO JSON-RPC payload appears
//      on stderr (the two channels are strictly separated).
//   6. finally: kill the server, remove the temp dir, always.
//
// Repo convention: the MCP entry point resolves the indexer template via a
// relative path first (2.4.1 stdio fix); the test-only module-resolution hook
// (test/fixtures/mcp-template-resolve-hook.js) simulates the installed-package
// environment and is a no-op from a plain source checkout. See also
// test/mcp-symlink-handshake-contract.test.js for the symlink-install regression.
// Run with: node --test test/stdout-framing-contract.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { QdrantClient } = require('@qdrant/js-client-rest');

const MCP_ENTRY = path.join(__dirname, '..', 'src', 'gsd-qdrant-mcp', 'index.js');
const RESOLVE_HOOK = path.join(__dirname, 'fixtures', 'mcp-template-resolve-hook.js');
const COLLECTION = 'gsd_memory'; // default serving collection — must pre-exist (R012 guard)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function reachableUrl() {
  return process.env.QDRANT_URL || 'http://localhost:6333';
}

test('stdout framing contract: every serving stdout line is JSON-RPC even with VERBOSE=1', { timeout: 600000 },
  async (t) => {
    const url = reachableUrl();
    const client = new QdrantClient({ url });

    // (0) Reachability probe — HARD FAIL, never a silent skip (repo convention).
    let collections;
    try {
      collections = await client.getCollections();
    } catch (err) {
      assert.fail(
        `Qdrant server unreachable at ${url}: ${err && err.message ? err.message : err}. ` +
        'This live stdout-framing probe requires a LIVE Qdrant (start it or set QDRANT_URL) — it never silently skips.',
      );
    }

    // (0b) R012 guard: the serving default collection must ALREADY exist, so the
    // server's init()/ensureCollection never creates or recreates a real
    // collection from this test. @qdrant/js-client-rest v1.19 returns
    // { collections: [{name}] } — NOT a bare array (MEM070).
    const list = Array.isArray(collections)
      ? collections
      : (collections && Array.isArray(collections.collections) ? collections.collections : []);
    const names = list.map((c) => (typeof c === 'string' ? c : c && c.name)).filter(Boolean);
    assert.ok(
      names.includes(COLLECTION),
      `Precondition violated: collection '${COLLECTION}' does not exist at ${url} (found: ${names.join(', ') || 'none'}). ` +
      'The serving default collection must pre-exist so this read-only probe never creates/recreates real state (R012).',
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-s04-framing-'));
    fs.mkdirSync(path.join(tmpDir, '.gsd'), { recursive: true }); // STATE_FILE/lock dir
    const lockPath = path.join(tmpDir, '.gsd', '.qdrant-sync.lock');
    let proc = null;

    // Strict line collector: EVERY non-empty completed stdout line must be a
    // JSON-RPC frame. Violations are recorded, never skipped.
    const lines = [];
    const violations = [];
    const responses = new Map(); // id → parsed frame
    const responseOrder = [];
    let stdoutClosedEarly = false;

    const consumeLine = (raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return; // empty lines carry no payload — tolerated
      lines.push(trimmed);
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (_) {
        violations.push({ kind: 'non-json', line: trimmed.slice(0, 200) });
        return;
      }
      if (!parsed || typeof parsed !== 'object' || parsed.jsonrpc !== '2.0') {
        violations.push({ kind: 'not-jsonrpc', line: trimmed.slice(0, 200) });
        return;
      }
      if (parsed.id !== undefined && parsed.id !== null) {
        if (responses.has(parsed.id)) {
          violations.push({ kind: 'duplicate-id', line: trimmed.slice(0, 200) });
        }
        responses.set(parsed.id, parsed);
        responseOrder.push(parsed.id);
      }
      // Server→client notifications (no id) are legitimate JSON-RPC frames too.
    };

    try {
      // (1) Spawn the REAL MCP server against the temp project with VERBOSE=1 —
      // the exact gate that used to inject console.log noise onto stdout.
      proc = childProcess.spawn(
        process.execPath,
        ['--require', RESOLVE_HOOK, MCP_ENTRY, '--project', tmpDir],
        {
          env: Object.assign({}, process.env, {
            QDRANT_URL: url,
            GSD_QDRANT_VERBOSE: '1',
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let spawnErr = null;
      proc.on('error', (err) => { spawnErr = String(err && err.message ? err.message : err); });

      const stderrParts = [];
      proc.stderr.on('data', (chunk) => stderrParts.push(chunk.toString('utf8')));
      proc.stdout.on('data', (chunk) => {
        const parts = chunk.toString('utf8').split('\n');
        for (let i = 0; i < parts.length - 1; i += 1) consumeLine(parts[i]);
        // parts[parts.length - 1] is the (possibly partial) unterminated tail —
        // only completed lines are frames; the tail is checked at session end.
      });
      proc.stdout.on('close', () => { stdoutClosedEarly = true; });

      const waitForResponse = async (id, timeoutMs, label) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          const resp = responses.get(id);
          if (resp) return resp;
          if (proc.exitCode !== null || stdoutClosedEarly) {
            assert.fail(
              `${label}: server exited (exitCode=${proc.exitCode}) before responding. ` +
              `stderr: ${stderrParts.join('').slice(-800)}`,
            );
          }
          await sleep(100);
        }
        assert.fail(
          `${label}: no JSON-RPC response for id=${id} within ${timeoutMs}ms. ` +
          `stdout violations: ${JSON.stringify(violations.slice(0, 3))} stderr: ${stderrParts.join('').slice(-800)}`,
        );
        throw new Error('unreachable');
      };

      // (2) Newline-delimited JSON-RPC session.
      proc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gsd-s04-framing', version: '1.0' } },
      }) + '\n');
      const init = await waitForResponse(1, 120000, 'initialize handshake');
      assert.ok(!init.error, `initialize returned an error: ${JSON.stringify(init.error)}`);
      assert.ok(init.result && (init.result.serverInfo || init.result.protocolVersion),
        'initialize result must carry serverInfo/protocolVersion');
      assert.strictEqual(proc.exitCode, null, 'server must stay alive after initialize');

      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      proc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'tools/list', params: {},
      }) + '\n');
      const tools = await waitForResponse(2, 120000, 'tools/list');
      assert.ok(!tools.error, `tools/list returned an error: ${JSON.stringify(tools.error)}`);
      const toolNames = (tools.result && Array.isArray(tools.result.tools) ? tools.result.tools : [])
        .map((tool) => tool.name);
      assert.ok(toolNames.includes('auto_retrieve'), `tools/list must expose auto_retrieve (got: ${toolNames.join(', ')})`);
      assert.ok(toolNames.includes('list_projects'), `tools/list must expose list_projects (got: ${toolNames.join(', ')})`);
      assert.strictEqual(proc.exitCode, null, 'server must stay alive after tools/list');

      proc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'list_projects', arguments: {} },
      }) + '\n');
      const listed = await waitForResponse(3, 120000, 'tools/call list_projects');
      assert.ok(!listed.error, `list_projects returned an error: ${JSON.stringify(listed.error)}`);
      assert.ok(listed.result && Array.isArray(listed.result.content),
        'list_projects result must carry a content array');
      assert.strictEqual(proc.exitCode, null, 'server must stay alive after list_projects');

      // auto_retrieve pays the ONNX pipeline init on a cold cache — generous timeout.
      proc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'auto_retrieve', arguments: { task: 'stdout framing probe', maxQueries: 1 } },
      }) + '\n');
      const retrieved = await waitForResponse(4, 300000, 'tools/call auto_retrieve');
      assert.ok(!retrieved.error, `auto_retrieve returned an error: ${JSON.stringify(retrieved.error)}`);
      assert.ok(retrieved.result && Array.isArray(retrieved.result.content),
        'auto_retrieve result must carry a content array (zero results is still a valid payload)');

      // (3) Response ordering: ids arrive in the order the requests were sent.
      if (spawnErr) assert.fail(`spawn of the MCP server failed: ${spawnErr}`);
      assert.deepStrictEqual(
        responseOrder, [1, 2, 3, 4],
        `responses must arrive in send order: got ${JSON.stringify(responseOrder)}`,
      );

      // (4) THE framing assertion: zero non-JSON-RPC lines on stdout.
      assert.deepStrictEqual(
        violations, [],
        `stdout framing violations (console.log noise on the transport): ${JSON.stringify(violations.slice(0, 5))}. ` +
        `Full stdout: ${lines.join(' | ').slice(0, 1000)}`,
      );
      assert.strictEqual(stdoutClosedEarly, false, 'server stdout closed early — framing session lost');
      assert.strictEqual(proc.exitCode, null, `serving process must stay alive through the whole session (exitCode=${proc.exitCode})`);

      // (5) Negative stderr assertions: verbose diagnostics DID move to stderr,
      // and NO JSON-RPC payload leaked onto stderr (channels strictly separate).
      const stderr = stderrParts.join('');
      const marker = ['[qdrant]', '[cache]', '[shared-sync]'].find((m) => stderr.includes(m));
      assert.ok(
        marker,
        `VERBOSE=1 diagnostics must appear on stderr (expected a '[qdrant]'/'[cache]'/'[shared-sync]' marker). stderr: ${stderr.slice(-800)}`,
      );
      const rpcOnStderr = stderr.split('\n').some((line) => {
        const trimmed = line.trim();
        if (!trimmed.includes('"jsonrpc"')) return false;
        try {
          const parsed = JSON.parse(trimmed);
          return parsed && parsed.jsonrpc === '2.0';
        } catch (_) {
          return false;
        }
      });
      assert.ok(!rpcOnStderr, 'no JSON-RPC payload may appear on stderr — the two channels are separate');
      assert.ok(!/CONNECTION_CLOSED/i.test(stderr), `stderr must not contain CONNECTION_CLOSED: ${stderr.slice(-500)}`);

      t.diagnostic(
        `framing session clean: ${lines.length} stdout lines, all JSON-RPC; responses in order [1,2,3,4]; ` +
        `verbose marker '${marker}' confirmed on stderr; server alive`,
      );
    } finally {
      if (proc && proc.exitCode === null) {
        proc.kill('SIGTERM');
        await new Promise((resolve) => {
          const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) { /* gone */ } resolve(); }, 5000);
          proc.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
      // Best-effort: kill a stuck detached sync child (it outlives the test by design).
      try {
        if (fs.existsSync(lockPath)) {
          const holderPid = Number(String(fs.readFileSync(lockPath, 'utf8')).trim());
          if (Number.isFinite(holderPid) && holderPid > 0) {
            try { process.kill(holderPid, 'SIGTERM'); } catch (_) { /* already gone */ }
          }
        }
      } catch (_) { /* best-effort */ }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });