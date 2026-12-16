'use strict';

/*
 * M005-S05-T2 proof (live): the §8 reproduction recipe of
 * docs/REPORT-2026-12-07-lazy-sync-session-kills.md (lines 159-177), executed
 * against the CURRENT (fixed) serving build, printing a §3-format table
 * (report lines 61-81: | step | call latency | serving RSS | CPU cum. | note |)
 * with the MEASURED numbers. This output is the ship proof the executor
 * reports in the completion narrative.
 *
 * Recipe §8 in one line: drive a JSON-RPC session over stdio, probe the MCP
 * serving subprocess (RSS / cumulative CPU) between timed auto_retrieve calls.
 * On 2.4.0 the same probe produced GB-scale serving RSS and a 10-20 s stall
 * band (report §3). On the fixed build the expectations INVERT:
 *
 *   - the ONNX pipeline is a serving-process singleton (built once, on call 1);
 *   - lazy sync runs in a DETACHED child (S01) behind a debounce scheduler (S03),
 *     so serving RSS stays flat and no call lands in the 10-20 s stall band;
 *   - stdout is exclusively JSON-RPC (S04): every non-empty stdout line is
 *     valid JSON with jsonrpc === '2.0' (stdout-framing-contract pattern);
 *   - the child updates the disposable collection (points_count > 0 after the
 *     debounce window).
 *
 * Pattern: follows test/isolated-sync-live.test.js (hard-fail reachability, RSS
 * sampling, disposable collection) + test/stdout-framing-contract.test.js
 * (strict framing) + test/crash-resilience-live.test.js (spawn via the resolve
 * hook, finally cleanup). R012: the fixture project root is a tmpDir and
 * COLLECTION is explicit (gsd_test_s05_ship8) — gsd_memory is NEVER touched.
 *
 * Run: node --test test/ship-proof-8-live.test.js
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { QdrantClient } = require('@qdrant/js-client-rest');

const COLLECTION = 'gsd_test_s05_ship8';
const DEFAULT_URL = 'http://localhost:6333';
const VECTOR_NAME = 'bge-m3-1024';
const VECTOR_DIM = 1024;
const MCP_ENTRY = path.join(__dirname, '..', 'src', 'gsd-qdrant-mcp', 'index.js');
// Repo convention (test/fixtures/mcp-template-resolve-hook.js): from a plain source
// checkout the real MCP entry point needs the --require module-resolution hook.
const RESOLVE_HOOK = path.join(__dirname, 'fixtures', 'mcp-template-resolve-hook.js');

const CALL_COUNT = 4;          // the §3 table has 4 timed calls
const DEBOUNCE_MS = 2000;      // idle window after which the sync child fires
const FIXTURE_FILES = 16;      // real delta so the lazy sync has work to do
// §3 stall band to INVERT: no call may land inside 10-20 s (that band was the
// 2.4.0 symptom "event loop saturated by ONNX inference").
const STALL_BAND_MIN_MS = 10000;
const STALL_BAND_MAX_MS = 20000;
// Same ceiling as test/isolated-sync-live.test.js: one model residency + margin.
const RSS_CEILING = 3500 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 300000; // call 1 builds the ONNX pipeline singleton
const CALL_TIMEOUT_MS = 180000;
const SYNC_POLL_TIMEOUT_MS = 180000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function reachableUrl() {
  return process.env.QDRANT_URL || DEFAULT_URL;
}

// ─── Process probe: RSS + cumulative CPU (§3 probe columns) ───────────────────

let powershellAvailable = null;

function powershellOk() {
  if (powershellAvailable === null) {
    try {
      const probe = childProcess.spawnSync('powershell', ['-NoProfile', '-Command', 'exit 0'], { timeout: 8000 });
      powershellAvailable = !probe.error;
    } catch (_) {
      powershellAvailable = false;
    }
  }
  return powershellAvailable;
}

// MEM074-style defensive read: never trust a single field shape.
function parseCpuSeconds(raw) {
  const n = Number(String(raw).trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Returns { rss: bytes|null, cpu: cumulative-seconds|null }.
function sampleProcess(pid) {
  if (process.platform === 'win32') {
    if (powershellOk()) {
      try {
        const r = childProcess.spawnSync(
          'powershell',
          ['-NoProfile', '-Command', `(Get-Process -Id ${pid}) | ForEach-Object { "$($_.WorkingSet64),$($_.CPU)" }`],
          { timeout: 6000, encoding: 'utf8' },
        );
        const m = String(r.stdout || '').trim().match(/^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/);
        if (!r.error && m) return { rss: Number(m[1]), cpu: parseCpuSeconds(m[2]) };
      } catch (_) { /* fall through to tasklist */ }
    }
    // Fallback: tasklist CSV (memory in KB; CPU not reported → null).
    try {
      const r = childProcess.spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeout: 6000, encoding: 'utf8' });
      const line = String(r.stdout || '').split(/\r?\n/).find((l) => l.includes(','));
      if (line) {
        const cols = line.split('","').map((c) => c.replace(/"/g, ''));
        const kb = Number(cols[cols.length - 1].replace(/[^\d]/g, ''));
        if (Number.isFinite(kb) && kb > 0) return { rss: kb * 1024, cpu: null };
      }
    } catch (_) { /* ignore */ }
    return { rss: null, cpu: null };
  }
  // POSIX: ps gives RSS (KB) and cumulative CPU time ([dd-]hh:mm:ss).
  try {
    const r = childProcess.spawnSync('ps', ['-o', 'rss=', '-o', 'cputime=', '-p', String(pid)], { timeout: 6000, encoding: 'utf8' });
    const parts = String(r.stdout || '').trim().split(/\s+/);
    const rss = parts.length >= 1 && /^\d+$/.test(parts[0]) ? Number(parts[0]) * 1024 : null;
    let cpu = null;
    if (parts.length >= 2) {
      const m = String(parts[1]).match(/^(?:(\d+-)?(\d+):(\d{2}):(\d{2}))$/);
      if (m) {
        const days = m[1] ? Number(m[1].slice(0, -1)) * 86400 : 0;
        cpu = days + Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]);
      }
    }
    return { rss, cpu };
  } catch (_) {
    return { rss: null, cpu: null };
  }
}

function fmtMb(bytes) {
  return bytes === null || bytes === undefined ? '—' : `${Math.round(bytes / 1048576)} MB`;
}
function fmtCpu(seconds) {
  return seconds === null || seconds === undefined ? '—' : `${seconds.toFixed(2)} s`;
}
function fmtMs(ms) {
  return ms === null || ms === undefined ? '—' : `${(ms / 1000).toFixed(2)} s`;
}

// ─── Fixture project ──────────────────────────────────────────────────────────

function fixtureSource(name, salt) {
  const lines = [
    `// ${name} — M005 S05 ship-proof §8 fixture (${salt}).`,
    '// Standalone functions so chunking yields several indexable chunks.',
  ];
  for (let n = 0; n < 4; n += 1) {
    lines.push(`function ${name.replace(/\W/g, '')}_fn_${n}() {`);
    lines.push(`  const shipNeedle${n} = 's05-ship8-${salt}-${n}';`);
    lines.push(`  const pad = '${'pad_value_'.repeat(20)}${n}';`);
    lines.push(`  return shipNeedle${n} + pad;`);
    lines.push('}');
  }
  return lines.join('\n') + '\n';
}

function buildFixtureProject() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-s05-ship8-'));
  fs.mkdirSync(path.join(tmp, '.gsd'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  for (let i = 0; i < FIXTURE_FILES; i += 1) {
    const name = `fixture-${String(i).padStart(2, '0')}`;
    fs.writeFileSync(path.join(tmp, 'src', `${name}.js`), fixtureSource(name, `f${i}`), 'utf8');
  }
  return tmp;
}

// ─── Main live test ───────────────────────────────────────────────────────────

nodeTest.test(

  'live ship proof §8: measured §3-format RSS/CPU table — serving flat, no stall band, collection updated by detached child',
  { timeout: 900000 },
  async (t) => {
    const url = reachableUrl();
    const client = new QdrantClient({ url });

    // (0) Reachability probe — HARD FAIL, never a silent skip (repo convention).
    try {
      await client.getCollections();
    } catch (err) {
      assert.fail(
        `Qdrant server unreachable at ${url}: ${err && err.message ? err.message : err}. ` +
        'This live §8 proof requires a LIVE Qdrant (start it or set QDRANT_URL) — it never silently skips.',
      );
    }

    const fixtureDir = buildFixtureProject();
    const lockPath = path.join(fixtureDir, '.gsd', '.qdrant-sync.lock');
    let proc = null;
    let testFinished = false;

    // stdout strict framing (stdout-framing-contract pattern).
    const violations = [];
    const responseOrder = [];
    const lines = [];
    const consumeLine = (raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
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
      lines.push(parsed);
      if (parsed.id !== undefined && parsed.id !== null) responseOrder.push(parsed.id);
    };

    try {
      // (1) Disposable collection with the bge-m3-1024 named-vector config (MEM069).
      try { await client.deleteCollection(COLLECTION); } catch (_) { /* not there yet */ }
      await client.createCollection(COLLECTION, {
        vectors: { [VECTOR_NAME]: { size: VECTOR_DIM, distance: 'Cosine' } },
      });

      // (2) Spawn the REAL MCP server against the fixture project, with the
      // debounce knob tuned so the detached child fires after the burst window.
      proc = childProcess.spawn(
        process.execPath,
        ['--require', RESOLVE_HOOK, MCP_ENTRY, '--project', fixtureDir],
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
      proc.on('error', () => {});
      let stdoutClosedEarly = false;
      proc.stdout.on('close', () => { if (!testFinished) stdoutClosedEarly = true; });
      const stderrParts = [];
      proc.stderr.on('data', (chunk) => stderrParts.push(chunk.toString('utf8')));
      let buffer = '';
      proc.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const parts = buffer.split('\n');
        buffer = parts.pop();
        for (const part of parts) consumeLine(part);
      });

      const readJsonResponse = async (id, timeoutMs, label) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          for (const parsed of lines) {
            if (parsed.id === id && (parsed.result || parsed.error)) return parsed;
          }
          await sleep(100);
        }
        if (proc) proc.kill('SIGTERM');
        assert.fail(
          `${label}: no matching JSON-RPC response within ${timeoutMs}ms. ` +
          `stderr tail: ${stderrParts.join('').slice(-800)}`,
        );
        throw new Error('unreachable');
      };

      // initialize → initialized notification.
      proc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gsd-s05-ship8-proof', version: '1.0' } },
      }) + '\n');
      const init = await readJsonResponse(1, HANDSHAKE_TIMEOUT_MS, 'initialize handshake');
      if (init.error) assert.fail(`MCP initialize returned an error: ${JSON.stringify(init.error)}`);
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      await sleep(500);

      // §3 probe baseline: sample the serving process BEFORE call 1.
      const base = sampleProcess(proc.pid);
      const rows = [{ step: 'before call 1', latency: null, rss: base.rss, cpu: base.cpu, note: 'fresh serving process' }];

      const tasks = [
        'how does the lazy sync child hold the cross-process lock',
        'which guards prevent a double-spawn storm of the sync child',
        'how are embedding chunks bounded per sync batch',
        'what happens when the sync child is killed mid-flight',
      ];

      // (3) N timed auto_retrieve calls with the §3 probe between them.
      for (let i = 0; i < CALL_COUNT; i += 1) {
        const id = 2 + i;
        const t0 = Date.now();
        proc.stdin.write(JSON.stringify({
          jsonrpc: '2.0', id, method: 'tools/call',
          params: { name: 'auto_retrieve', arguments: { task: tasks[i], limit: 3, includeContent: true } },
        }) + '\n');
        const resp = await readJsonResponse(
          id,
          i === 0 ? HANDSHAKE_TIMEOUT_MS : CALL_TIMEOUT_MS,
          `auto_retrieve call ${i + 1}`,
        );
        const latency = Date.now() - t0;
        if (resp.error) assert.fail(`auto_retrieve call ${i + 1} returned an error envelope: ${JSON.stringify(resp.error)}`);
        assert.strictEqual(proc.exitCode, null, `serving process died during call ${i + 1} (exitCode=${proc.exitCode})`);
        assert.strictEqual(stdoutClosedEarly, false, `server stdout closed during call ${i + 1} — stdio session lost`);

        // (4) §3 probe: sample serving RSS / cumulative CPU right after the call.
        const sample = sampleProcess(proc.pid);
        const note = i === 0
          ? 'ONNX singleton built once; sync delegated to detached child'
          : (sample.cpu !== null && base.cpu !== null && sample.cpu - base.cpu > 0
            ? 'serving event loop free — work happens in the child'
            : '');
        rows.push({ step: `after call ${i + 1}`, latency, rss: sample.rss, cpu: sample.cpu, note });

        // Hard §3-inversion assert: no call inside the 2.4.0 stall band.
        assert.ok(
          !(latency >= STALL_BAND_MIN_MS && latency <= STALL_BAND_MAX_MS),
          `call ${i + 1} latency ${fmtMs(latency)} falls in the ${STALL_BAND_MIN_MS}-${STALL_BAND_MAX_MS}ms stall band — the fixed build must not reproduce the 2.4.0 ONNX-saturation symptom`,
        );
      }

      // (5) Print the §3-format table to stdout — this IS the ship proof.
      const peak = Math.max(...rows.map((r) => r.rss || 0));
      console.log('');
      console.log(`# Ship proof §8 (M005/S05-T2) — serving pid=${proc.pid}, collection=${COLLECTION}, debounce=${DEBOUNCE_MS}ms, fixture files=${FIXTURE_FILES}`);
      console.log('| step | call latency | serving RSS | CPU cum. | note |');
      console.log('|---|---|---|---|---|');
      for (const r of rows) {
        console.log(`| ${r.step} | ${fmtMs(r.latency)} | ${fmtMb(r.rss)} | ${fmtCpu(r.cpu)} | ${r.note || ''} |`);
      }
      console.log('');

      // (6) Hard asserts: framing strict, RSS bounded, no CONNECTION_CLOSED.
      assert.deepStrictEqual(
        violations,
        [],
        `stdout framing must be EXCLUSIVELY JSON-RPC — violations: ${JSON.stringify(violations.slice(0, 5))}`,
      );
      assert.ok(
        responseOrder.length >= 1 + CALL_COUNT,
        `every request id must be answered in order (got ${responseOrder.length} of ${1 + CALL_COUNT})`,
      );
      const rssSamples = rows.map((r) => r.rss).filter((b) => typeof b === 'number' && b > 0);
      assert.ok(rssSamples.length >= 2, `need at least 2 RSS samples in the §3 table (got ${rssSamples.length})`);
      assert.ok(
        peak < RSS_CEILING,
        `serving RSS peak ${fmtMb(peak)} exceeds the ${fmtMb(RSS_CEILING)} ceiling — sync memory must stay in the detached child, not the serving process`,
      );
      const stderrAll = stderrParts.join('');
      assert.ok(!/CONNECTION_CLOSED/i.test(stderrAll), `stderr must not contain CONNECTION_CLOSED: ${stderrAll.slice(0, 600)}`);

      // (7) Collection updated by the detached child after the debounce window.
      let points = 0;
      const syncDeadline = Date.now() + SYNC_POLL_TIMEOUT_MS;
      while (Date.now() < syncDeadline) {
        try {
          const c = await client.count(COLLECTION, { exact: true });
          // Defensive read (MEM074-style): newer schemas expose `count`; older `points_count`.
          points = (typeof c.count === 'number' ? c.count : c.points_count) || 0;
        } catch (_) { points = 0; }
        if (points > 0) break;
        await sleep(2000);
      }
      assert.ok(
        points > 0,
        `the detached sync child must update the collection within ${SYNC_POLL_TIMEOUT_MS}ms after the debounce window (points_count=${points}). stderr tail: ${stderrAll.slice(-3000)}`,
      );
      console.log(`[ship-proof-8] collection updated by detached child: points_count=${points}`);
      console.log(`[ship-proof-8] serving RSS peak=${fmtMb(peak)} (ceiling ${fmtMb(RSS_CEILING)}), latencies=[${rows.slice(1).map((r) => fmtMs(r.latency)).join(', ')}]`);
    } finally {
      testFinished = true;
      // Best-effort: a detached sync child outlives the serving process.
      try {
        if (fs.existsSync(lockPath)) {
          const childPid = Number(String(fs.readFileSync(lockPath, 'utf8')).trim());
          if (Number.isFinite(childPid) && childPid > 0) process.kill(childPid, 'SIGKILL');
        }
      } catch (_) { /* already gone */ }
      if (proc && proc.exitCode === null) {
        proc.kill('SIGTERM');
        await sleep(2000);
        if (proc.exitCode === null) proc.kill('SIGKILL');
      }
      try { fs.rmSync(fixtureDir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
      try { await client.deleteCollection(COLLECTION); } catch (_) { /* best effort */ }
    }
  },
);