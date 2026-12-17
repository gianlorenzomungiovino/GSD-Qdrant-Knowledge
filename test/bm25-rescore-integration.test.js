'use strict';

/*
 * M004-S02-T3 proof: server-side BM25 re-score integration/regression/degradation at
 * BOTH entry points (CLI context + MCP auto_retrieve), against a LIVE Qdrant 1.20 server.
 *
 * Why this exists: S02-T1 proved the helper + composite contract offline; S02-T2 wired
 * bm25Rescore into src/gsd-qdrant-template.js searchWithContext, src/cli.js runContext and
 * src/gsd-qdrant-mcp/index.js auto_retrieve. Unit tests alone prove nothing about the REAL
 * re-score against a live server, nor that BM25 participates without losing useful results,
 * nor the observable degradation when the full-text index is absent. This test runs the real
 * CLI `context` command and the real MCP server (stdio JSON-RPC) over TWO disposable
 * collections that share the SAME fixture: one WITH the BM25 full-text index on 'content',
 * one WITHOUT it (via the pre-1.20 simulation hook). It asserts:
 *   - found chunk identity anchored on chunk_index (never derived from content — MEM037);
 *   - adjacency + linked-docs present (R001 / R003-through-entry);
 *   - BM25 participation: an id with bm25>0 makes the composite strictly higher than the
 *     bm25=0 baseline, and the additive composite never subtracts (D035);
 *   - never-subtractive regression: the baseline (no-index) found-above-threshold source set
 *     is a subset of the indexed found source set (nothing useful is lost);
 *   - observable degradation: no-index run exits 0, produces output, logs
 *     '[qdrant] bm25 re-score skipped: <reason' (stderr), never throws; indexed run logs
 *     '[qdrant] bm25 re-score: <n> re-scored' and is silent about skip.
 *
 * Run: node --test test/bm25-rescore-integration.test.js
 * Requires a live Qdrant server: process.env.QDRANT_URL, default http://localhost:6333.
 * If the server is unreachable the proof HARD-FAILS with a clear message — never a silent skip.
 *
 * R009: the fixture owns collections `gsd_test_s02_bm25` and `gsd_test_s02_bm25_noidx`
 * (explicit names, never read from .mcp.json) and deletes BOTH in `finally`, even when an
 * assertion in the middle fails.
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('path');
const childProcess = require('node:child_process');
const { QdrantClient } = require('@qdrant/js-client-rest');

const { bm25Rescore } = require('../src/bm25-rescore.js');
const { calculateCompositeScore } = require('../src/re-ranking.js');

const COLLECTION = 'gsd_test_s02_bm25';
const COLLECTION_NOIDX = 'gsd_test_s02_bm25_noidx';
const DEFAULT_URL = 'http://localhost:6333';
const GSD_ID = 'M987';

const CODE_REL = 'src/widget/s02-widget-M987.js';
const DOC_REL = '.gsd/M987-CONTEXT.md';

// Identifier that the `code` tokenizer tokenizes from BOTH the chunk content and the
// query text, but that a dense embedding of the short query alone does NOT push above
// 0.70 on its own — so BM25 is the signal that ranks/promotes it. Unique across chunks.
const NEEDLE = 'bm25RescoreNeedleToken';

const CLI_ENTRY = join(__dirname, '..', 'src', 'cli.js');
const MCP_ENTRY = join(__dirname, '..', 'src', 'gsd-qdrant-mcp', 'index.js');
const DEGRADE_HOOK = join(__dirname, 'fixtures', 'bm25-degrade-hook.js');
const RESOLVE_HOOK = join(__dirname, 'fixtures', 'mcp-template-resolve-hook.js');

function reachableUrl() {
  return process.env.QDRANT_URL || DEFAULT_URL;
}

function spawnStatusOf(r) {
  if (typeof r.exitCode === 'number') return r.exitCode;
  if (typeof r.status === 'number') return r.status;
  return undefined;
}

// Same bounded-retry net guard as chunk-adjacency-integration.test.js: a Windows keep-alive
// blip retries only when a server probe proves the server is healthy.
async function withNetRetry(label, fn) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      const net = /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(String(err && err.message ? err.message : err));
      lastErr = err;
      if (!net || attempt === 2) break;
      const probe = new QdrantClient({ url: reachableUrl() });
      try {
        await probe.getCollections();
      } catch (probeErr) {
        throw new Error(`${label}: connection failed (${String(err && err.message)}) AND server probe also failed (${String(probeErr && probeErr.message)}) — the server is genuinely unreachable, hard-fail.`);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastErr;
}

// Fixture source: ~950-char single-declaration functions → one function per chunk at the
// 1500 ceiling; 6 functions fn_000..fn_005, the needle inside fn_002; every body ends with
// // fn_NNN_END. Header comment forms its own chunk 0. Guarantees >= 2 chunks for adjacency.
function padStr(len, salt) {
  const unit = `_${salt}_pad_`;
  let s = '';
  let i = 0;
  while (s.length < len) s += unit + i, (i += 1);
  return s.slice(0, len);
}

function widgetSource() {
  const lines = [
    `// s02-widget-M987.js — BM25 re-score fixture (${GSD_ID}).`,
    '// One single-declaration ~950-char function per chunk.',
    '// keep-stable: no nested top-level declarations.',
  ];
  for (let n = 0; n < 6; n += 1) {
    const id = String(n).padStart(3, '0');
    lines.push(`function fn_${id}() {`);
    if (n === 2) lines.push(`  const ${NEEDLE} = 'bm25-needle-value';`);
    lines.push(`  const a0 = '${padStr(280, 'alpha' + id)}';`);
    lines.push(`  const a1 = '${padStr(280, 'beta' + id)}';`);
    const tail = n === 2 ? `  return a0 + a1 + ${NEEDLE}; // fn_${id}_END` : `  return a0 + a1; // fn_${id}_END`;
    lines.push(tail);
    lines.push('}');
  }
  return lines.join('\n') + '\n';
}

function buildFixtureProject() {
  const tmp = fs.mkdtempSync(join(os.tmpdir(), 'gsd-s02-bm25-'));
  fs.mkdirSync(join(tmp, '.gsd'), { recursive: true });
  fs.mkdirSync(join(tmp, 'src', 'widget'), { recursive: true });
  fs.writeFileSync(join(tmp, '.gsd', 'M987-CONTEXT.md'), [
    `# M987 Context Fixture (${GSD_ID})`,
    '',
    `GSD ID ${GSD_ID} — S02 BM25 re-score documentation fixture.`,
    'Describes the bm25RescoreNeedleToken re-score concepts and auto_retrieve behavior.',
    '',
  ].join('\n'));
  fs.writeFileSync(join(tmp, 'src', 'widget', 's02-widget-M987.js'), widgetSource());
  return tmp;
}

// ---------------------------------------------------------------------------
// Round-trip the real MCP server over newline-delimited JSON-RPC on stdio.
// Explicit env only (COLLECTION_NAME + QDRANT_URL), never .mcp.json. Optional
// --require hook (degrade simulation). Returns the parsed tools/call payload for id=2.
// ---------------------------------------------------------------------------
async function mcpAutoRetrieve(taskText, collection, hookPath, callTimeoutMs) {
  const url = reachableUrl();
  const args = hookPath ? ['--require', hookPath, MCP_ENTRY] : [MCP_ENTRY];
  const proc = childProcess.spawn('node', args, { env: { COLLECTION_NAME: collection, QDRANT_URL: url } });
  let spawnErr = null;
  proc.on('error', (err) => { spawnErr = String(err && err.message ? err.message : err); });
  const stderrParts = [];
  proc.stderr.on('data', (chunk) => stderrParts.push(chunk.toString('utf8')));
  // Diagnostic race guard: the MCP server writes stderr AFTER the JSON-RPC response line
  // (the re-score/skip signals are logged while the result is being assembled). Killing the
  // child the instant the response arrives drops those buffered bytes under concurrent suite
  // load, so assertions on stderr would read a truncated log. Drain with a bounded settle
  // window, then SIGTERM and wait for the process to close so every chunk is delivered.
  const settled = new Promise((r) => proc.on('close', r));
  const drainAndClose = async () => {
    await new Promise((r) => setTimeout(r, 400));
    proc.kill('SIGTERM');
    await settled;
  };
  const lines = [];
  proc.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    const parts = text.split('\n');
    for (let i = 0; i < parts.length - 1; i += 1) lines.push(parts[i]);
  });

  const readJsonLine = async (pred, timeoutMs, label) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed[0] !== '{') continue;
        let parsed;
        try { parsed = JSON.parse(trimmed); } catch (err) { continue; } // console noise, not JSON-RPC
        if (pred(parsed)) return { parsed, stderr: stderrParts.join('') };
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    proc.kill('SIGTERM');
    assert.fail(`${label}: no matching JSON-RPC line within ${timeoutMs}ms. stdout noise: ${lines.join(' | ').slice(0, 500)} stderr: ${stderrParts.join('').slice(0, 500)}`);
    throw new Error('unreachable');
  };

  proc.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gsd-s02-integration', version: '1.0' } },
  }) + '\n');
  const init = (await readJsonLine((m) => m.id === 1 && (m.result || m.error), 180000, 'initialize handshake'));
  if (init.parsed.error) {
    proc.kill('SIGTERM');
    assert.fail(`MCP initialize returned an error: ${JSON.stringify(init.parsed.error)}`);
  }

  proc.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'auto_retrieve', arguments: { task: taskText, limit: 3, includeContent: true } },
  }) + '\n');
  const call = (await readJsonLine((m) => m.id === 2 && (m.result || m.error), callTimeoutMs, 'auto_retrieve response'));
  await drainAndClose();
  if (spawnErr) assert.fail(`spawn of the MCP server failed: ${spawnErr}`);
  if (call.parsed.error) assert.fail(`MCP tools/call returned an error envelope: ${JSON.stringify(call.parsed.error)}`);
  call.stderr = stderrParts.join('');
  const textBlock = call.parsed.result && call.parsed.result.content && call.parsed.result.content[0];
  assert.ok(textBlock && textBlock.type === 'text', 'MCP response must carry a text content block');
  const payload = JSON.parse(textBlock.text);
  assert.ok(Array.isArray(payload.results), 'auto_retrieve payload must expose a results array');
  return { payload, stderr: call.stderr };
}

function runCliContext(queryText, collection, url, extraRequireArgs, project) {
  // --project <fixture>: keeps the CLI lazy-sync trigger scoped to the fixture
  // project (fresh sync-state → no background sync) instead of the inherited cwd.
  const base = [CLI_ENTRY, 'context', queryText, '--collection', collection, '--qdrant-url', url];
  if (project) base.push('--project', project);
  const argv = extraRequireArgs ? [...extraRequireArgs, ...base]
    : base;
  const r = childProcess.spawnSync('node', argv, {
    env: Object.assign(Object.assign({}, process.env), { GSD_QDRANT_VERBOSE: '1' }),
    timeout: 600000,
  });
  if (r.error) assert.fail(`CLI context spawn failed (${collection}): ${r.error.code}: ${r.error.message}`);
  assert.strictEqual(spawnStatusOf(r), 0, `CLI context must exit 0 for collection ${collection}`);
  return { stdout: String(r.stdout), stderr: String(r.stderr) };
}

// Linked-docs surfacing depends on the correlated doc's dense similarity crossing the
// 0.70 found-threshold. With a cold embedding (MEM106/L045) the very first CLI context can
// score the fixture doc just below 0.70, so the related-docs footer is empty on a cold run.
// netRetry above covers network errors only — NOT a score-threshold miss. Warm the embedding
// model by repeating the context call a bounded number of times until the marker appears, so
// a run that never surfaces the signal fails loudly (R003 semantics preserved).
// The marker is checked on BOTH streams: the related-docs footer goes to stdout (Step C),
// while the BM25 skip signal goes to stderr (Step D, '[qdrant] bm25 re-score skipped:').
// Checking only stdout made the Step-D warmup blind to its own signal: every attempt ran
// to exhaustion, and a cold-embedding run whose dense found set stayed empty (bm25Rescore
// returns skipped:false without logging) then failed the skip assertion — the flake this
// fixes. The caller still asserts on the returned result, so a missing signal fails loudly.
function runCliContextUntilMarker(queryText, collection, url, extraRequireArgs, marker, project, maxAttempts = 3) {
  let last = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const res = runCliContext(queryText, collection, url, extraRequireArgs, project);
    last = res;
    if (res.stdout.includes(marker) || res.stderr.includes(marker)) return res;
  }
  return last;
}

function cliSync(project, collection, url, hookPath) {
  const req = hookPath ? ` --require "${hookPath}"` : '';
  const cmd = `node${req} "${CLI_ENTRY}" sync --project "${project}" --collection ${collection} --qdrant-url ${url}`;
  try {
    return childProcess.execSync(cmd, { timeout: 300000 }).toString();
  } catch (err) {
    const out = (err && err.output ? String(err.output) : '') || (err && err.message ? String(err.message) : '');
    assert.fail(`CLI sync of the fixture into ${collection} must exit 0: ${out}`);
    throw new Error('unreachable');
  }
}

// The live suites run concurrently under `npm test`: the embedding pipeline saturates CPU,
// so an upsert HTTP request can hit a Windows keep-alive blip ('fetch failed') mid-sync.
// That is a transport fault, not a fixture bug: retry the sync a bounded number of times,
// probing the server between attempts and clearing the partially-synced collection first so
// a retry never inherits half-written points. A genuinely unreachable server (probe fails)
// or a third exhausted attempt hard-fails with the captured sync output — never silent.
async function cliSyncWithRetry(project, collection, url, hookPath) {
  let lastOut = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let out;
    try {
      out = cliSync(project, collection, url, hookPath);
    } catch (err) {
      out = String(err && err.message ? err.message : err);
    }
    lastOut = out;
    if (/Sync complete/i.test(out)) return out;
    const transport = /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|Sync failed/i.test(out);
    if (!transport) break;
    const probe = new QdrantClient({ url });
    try {
      await probe.getCollections();
    } catch (probeErr) {
      assert.fail(`CLI sync into ${collection} failed (${out.slice(0, 200)}) AND server probe also failed (${String(probeErr && probeErr.message)}) — the server is genuinely unreachable, hard-fail.`);
    }
    try { await probe.deleteCollection(collection); } catch (err) { /* partial collection may already be gone */ }
    await new Promise((r) => setTimeout(r, 1500));
  }
  assert.fail(`CLI sync of the fixture into ${collection} must exit 0 after bounded retries: ${lastOut}`);
  throw new Error('unreachable');
}

// Same bounded-warming contract as runCliContextUntilMarker, for the MCP round-trip:
// with a cold embedding the degraded run can find no candidates, so bm25Rescore never
// logs the skip signal. Repeat the round-trip a bounded number of times until the marker
// appears; the caller's assertion still fails loudly when the marker never surfaces.
async function mcpAutoRetrieveUntilMarker(taskText, collection, hookPath, marker, callTimeoutMs, maxAttempts = 3) {
  let last = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const res = await mcpAutoRetrieve(taskText, collection, hookPath, callTimeoutMs);
    last = res;
    if (res.stderr.includes(marker)) return res;
  }
  return last;
}

// Predicate variant for markers that need a parsed numeric value (e.g. the re-score count).
async function mcpAutoRetrieveUntilPred(taskText, collection, hookPath, pred, callTimeoutMs, maxAttempts = 3) {
  let last = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const res = await mcpAutoRetrieve(taskText, collection, hookPath, callTimeoutMs);
    last = res;
    if (pred(res.stderr, res.payload)) return res;
  }
  return last;
}

function codeFoundEntries(payload) {
  return payload.results.filter((r) => r && r.type === 'code' && r.role === 'found');
}

function foundSources(payload) {
  const set = new Set();
  for (const e of codeFoundEntries(payload)) if (typeof e.source === 'string') set.add(e.source);
  return set;
}

function needleEntry(payload) {
  // A code entry (found OR adjacency) whose content carries the needle. Identity is
  // anchored on the structured chunk_index (MEM037), never guessed from content alone.
  for (const e of payload.results) {
    if (e && e.type === 'code' && typeof e.content === 'string' && e.content.includes(NEEDLE)) return e;
  }
  return null;
}

function reScoredLine(stderr) {
  return /\[qdrant\] bm25 re-score: (\d+) re-scored/.exec(stderr);
}

function skippedLine(stderr) {
  return /\[qdrant\] bm25 re-score skipped: /.test(stderr);
}

// ---------------------------------------------------------------------------
nodeTest.test('integration: live sync + CLI context + MCP auto_retrieve participate in BM25 ranking and degrade observably', async (t) => {
  const url = reachableUrl();
  const client = new QdrantClient({ url });

  // reachability probe: real API call, hard-fail with a clear message (never a silent skip)
  try {
    await client.getCollections();
  } catch (err) {
    throw new Error(
      `Qdrant server unreachable at ${url} — the S02 BM25 re-score proof requires a live server. ` +
      'Start it (e.g. localhost:6333) or set QDRANT_URL. Probe error: ' +
      (err && err.message ? String(err.message) : String(err)),
    );
  }
  // clean any leftover from a crashed prior run
  for (const c of [COLLECTION, COLLECTION_NOIDX]) {
    try { await withNetRetry(`pre-clean ${c}`, () => client.deleteCollection(c)); } catch (err) { /* not an error path */ }
  }

  const tmp = buildFixtureProject();
  try {
    // --- Step A: real CLI sync into the indexed collection -------------------
    const syncIdx = await cliSyncWithRetry(tmp, COLLECTION, url, null);
    assert.ok(/Sync complete/i.test(syncIdx), 'CLI sync (indexed) must print its success line');

    // --- Step B: degraded collection (pre-1.20 simulation hook) --------------
    // Same fixture, but the BM25 full-text index on 'content' is never created, so the
    // server-side text query at re-score time fails and degrades observably.
    const syncNoidx = await cliSyncWithRetry(tmp, COLLECTION_NOIDX, url, DEGRADE_HOOK);
    assert.ok(/Sync complete/i.test(syncNoidx), 'CLI sync (degraded) must print its success line');
    // The degradation is proven directly below: a helper re-score on COLLECTION_NOIDX
    // must SKIP (the content index was never created), never throw. No stdout capture needed.

    // Confirm the degraded collection genuinely lacks the content index: a direct helper
    // call must SKIP (never throws) with a reason. The indexed helper must NOT skip.
    const scrolledIdx = await withNetRetry(`scroll ${COLLECTION}`, () => client.scroll(COLLECTION, { limit: 200, with_payload: true }));
    const codeIds = scrolledIdx.points.filter((p) => p.payload && p.payload.type === 'code').map((p) => p.id);
    assert.ok(codeIds.length >= 2, 'indexed sync must have >= 2 code chunks (adjacency needs a neighbor)');
    const needlePoints = scrolledIdx.points.filter((p) => p.payload && p.payload.type === 'code' && String(p.payload.content || '').includes(NEEDLE));
    assert.strictEqual(needlePoints.length, 1, `exactly one stored code chunk must contain ${NEEDLE}`);
    // source+chunkIndex -> point id map (identity anchor) for every stored code chunk.
    const idOfChunk = new Map();
    for (const p of scrolledIdx.points) {
      const pl = p.payload || {};
      if (pl.type !== 'code') continue;
      idOfChunk.set(`${pl.source}|${pl.chunkIndex}`, p.id);
    }

    const idxHelper = await withNetRetry(`bm25Rescore ${COLLECTION}`, () => bm25Rescore(client, COLLECTION, codeIds, NEEDLE));
    assert.strictEqual(idxHelper.skipped, false, 'indexed helper must re-score (not skip)');
    assert.ok(idxHelper.map.size >= 1, 'indexed helper must produce at least one bounded bm25 contribution');
    const needleId = needlePoints[0].id;
    assert.ok(idxHelper.map.has(needleId), 'the needle chunk must be re-scored by BM25');
    assert.ok((idxHelper.map.get(needleId) || 0) > 0, 'the needle chunk must carry a positive bounded bm25 contribution');
    for (const [, v] of idxHelper.map) assert.ok(v >= 0 && v <= 1, 'every bm25 contribution must be bounded [0,1]');

    const noidxHelper = await withNetRetry(`bm25Rescore ${COLLECTION_NOIDX}`, () => bm25Rescore(client, COLLECTION_NOIDX, codeIds, NEEDLE));
    assert.strictEqual(noidxHelper.skipped, true, 'degraded helper must skip (index absent), never throw');
    assert.strictEqual(noidxHelper.map.size, 0, 'degraded helper must produce an empty map');
    assert.ok(noidxHelper.reason && noidxHelper.reason.length > 0, 'degraded helper must surface a reason');

    // --- Step C: CLI context on the INDEXED collection (success silent, no skip) ---
    const cliIdx = runCliContextUntilMarker(NEEDLE, COLLECTION, url, null, 'M987-CONTEXT', tmp);
    assert.ok(/[^\n]*(│|\|)/.test(cliIdx.stdout), 'indexed CLI context must still print the results table');
    // Linked-docs path through the CLI entry point (R003-through-entry): the related-docs
    // footer surfaces the correlated fixture doc (same contract as chunk-adjacency).
    assert.ok(cliIdx.stdout.includes('M987-CONTEXT'), 'indexed CLI context related-docs must surface the correlated fixture doc (R003)');
    const idxRe = reScoredLine(cliIdx.stderr);
    assert.ok(idxRe, 'indexed CLI context must log "[qdrant] bm25 re-score: <n> re-scored"');
    assert.ok(Number(idxRe[1]) >= 1, 'indexed CLI context must re-score >= 1 candidates');
    assert.ok(!skippedLine(cliIdx.stderr), 'indexed CLI context must NOT log a skip signal (silent success)');

    // --- Step D: CLI context on the DEGRADED collection (observable skip, never throw) ---
    // The degraded run must still exercise the re-score branch: with a cold embedding the
    // dense found set can be empty, and bm25Rescore returns {skipped:false} without logging
    // anything (no candidates to re-score). Warm the call the same way as Step C so the
    // observable skip signal is deterministic — bounded retries, the assertion still fails
    // loudly if the skip never appears.
    const cliNoidx = runCliContextUntilMarker(NEEDLE, COLLECTION_NOIDX, url, ['--require', DEGRADE_HOOK], 'bm25 re-score skipped:', tmp);
    assert.ok(/[^\n]*(│|\|)/.test(cliNoidx.stdout), 'degraded CLI context must still produce output (never fatal)');
    assert.ok(skippedLine(cliNoidx.stderr), 'degraded CLI context must log "[qdrant] bm25 re-score skipped: <reason"');
    assert.ok(!reScoredLine(cliNoidx.stderr), 'degraded CLI context must NOT report a successful re-score');

    // --- Step E: MCP auto_retrieve on the INDEXED collection ---
    // Cold-embedding guard (MEM106/L045): a cold dense run can find no candidates above the
    // threshold, so the re-score line reports 0. Repeat the round-trip a bounded number of
    // times until it reports >= 1 candidate; the assertions below still fail loudly when the
    // signal never surfaces.
    const mcpIdx = await mcpAutoRetrieveUntilPred(NEEDLE, COLLECTION, RESOLVE_HOOK, (stderrText) => {
      const m = reScoredLine(stderrText);
      return m && Number(m[1]) >= 1;
    }, 600000);
    assert.ok(mcpIdx.payload.results.length >= 1, 'indexed MCP must produce results');
    const idxRe2 = reScoredLine(mcpIdx.stderr);
    assert.ok(idxRe2, 'indexed MCP must log "[qdrant] bm25 re-score: <n> re-scored"');
    assert.ok(Number(idxRe2[1]) >= 1, 'indexed MCP must re-score >= 1 candidates');
    assert.ok(!skippedLine(mcpIdx.stderr), 'indexed MCP must NOT log a skip signal');

    // Found chunk identity anchored on chunk_index (MEM037) — never derived from content.
    const idxNeedle = needleEntry(mcpIdx.payload);
    assert.ok(idxNeedle, 'indexed MCP must present a code entry containing the needle');
    assert.ok(Number.isInteger(idxNeedle.chunk_index), 'needle chunk identity must be anchored on the structured chunk_index (MEM037)');
    assert.ok(idOfChunk.has(`${idxNeedle.source}|${idxNeedle.chunk_index}`), 'needle chunk id must be recoverable from source+chunk_index');

    // Adjacency present (R001): a neighbor chunk of the same source is presented, or the
    // file-level coverage marker is emitted for the needle's source.
    const adjPresent = mcpIdx.payload.results.some((r) =>
      r && r.type === 'code' && r.source === idxNeedle.source && r.role === 'adjacency')
      || mcpIdx.payload.results.some((r) => r && r.fileCoverage && r.source === idxNeedle.source);
    assert.ok(adjPresent, 'adjacency/coverage for the needle source must be presented (R001)');

    // Linked-docs present (R003-through-entry) is asserted via the CLI related-docs footer
    // (Step C above); the MCP payload dedup is per-project and may legitimately keep a
    // higher-scored code chunk instead of the doc, so it is not asserted here.

    // --- Step F: MCP auto_retrieve on the DEGRADED collection ---
    const mcpNoidx = await mcpAutoRetrieveUntilMarker(NEEDLE, COLLECTION_NOIDX, DEGRADE_HOOK, 'bm25 re-score skipped:', 600000);
    assert.ok(mcpNoidx.payload.results.length >= 1, 'degraded MCP must produce output (never fatal)');
    assert.ok(skippedLine(mcpNoidx.stderr), 'degraded MCP must log "[qdrant] bm25 re-score skipped: <reason"');
    assert.ok(!reScoredLine(mcpNoidx.stderr), 'degraded MCP must NOT report a successful re-score');
    const noidxNeedle = needleEntry(mcpNoidx.payload);
    assert.ok(noidxNeedle, 'degraded MCP must still present the needle chunk (bm25=0 baseline)');

    // --- Step G: BM25 PARTICIPATION — a found entry whose id carries a positive bm25
    // contribution has a strictly higher composite than the SAME chunk in the baseline.
    // Dense inputs are identical between the two collections (same fixture, same embeddings),
    // so the additive bm25 term is the only relevance_score delta for that chunk.
    let participated = false;
    const baseFound = codeFoundEntries(mcpNoidx.payload);
    for (const e of codeFoundEntries(mcpIdx.payload)) {
      const id = idOfChunk.get(`${e.source}|${e.chunk_index}`);
      const bm25 = id != null ? idxHelper.map.get(id) : 0;
      if (!bm25 || bm25 <= 0) continue;
      // The entry point used a positive bm25 contribution for this found chunk's composite:
      // BM25 is participating in the ranking, not merely logged.
      participated = true;
      const base = baseFound.find((b) => b.source === e.source && b.chunk_index === e.chunk_index);
      if (!base || typeof base.relevance_score !== 'number' || typeof e.relevance_score !== 'number') continue;
      if (base.relevance_score < 0.95) {
        assert.ok(e.relevance_score > base.relevance_score,
          `BM25 must strictly increase the composite for source ${e.source} chunk ${e.chunk_index}: indexed=${e.relevance_score} baseline=${base.relevance_score}`);
      } else {
        assert.ok(e.relevance_score >= base.relevance_score, 'BM25 must never decrease the composite (clamp boundary)');
      }
    }
    assert.ok(participated, 'BM25 must participate: at least one found entry carries a positive bm25 contribution in its composite');

    // Composite monotonicity (D035) on the REAL server score: bm25>0 never subtracts.
    const args = { similarity: 0.8, timestamp: Date.now(), importance: 5, projectId: 'p', callerProjectId: 'p' };
    const noB = calculateCompositeScore({ ...args, bm25: 0 });
    const withB = calculateCompositeScore({ ...args, bm25: idxHelper.map.get(needleId) });
    assert.ok(withB >= noB, `additive composite must never subtract (with=${withB} without=${noB})`);

    // --- Step H: NEVER-SUBTRACTIVE REGRESSION — baseline found ⊆ indexed found ---
    const baseSources = foundSources(mcpNoidx.payload);
    const idxSources = foundSources(mcpIdx.payload);
    for (const s of baseSources) {
      assert.ok(idxSources.has(s), `never-subtractive regression: baseline found source "${s}" must remain found in the indexed run (nothing useful is lost)`);
    }
    assert.ok(idxSources.size >= baseSources.size, 'indexed found source set must be >= baseline (bm25 only adds)');
  } finally {
    // R009: cleanup runs even when an assertion above threw
    for (const c of [COLLECTION, COLLECTION_NOIDX]) {
      try {
        await withNetRetry(`cleanup delete ${c}`, () => client.deleteCollection(c));
      } catch (err) { /* cleanup best-effort on an unreachable server */ }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R009 cleanup proof: after THIS fixture's lifecycle, its own disposable collections
// (`gsd_test_s02_bm25` + `gsd_test_s02_bm25_noidx`) must be gone. The assertion is
// scoped to the fixture's OWN collection names, not every `gsd_test_*` prefix: node --test
// runs live-integration files concurrently, so other slices' fixtures (e.g.
// gsd_test_s04_adjacency, gsd_test_s03_correlation) can legitimately be alive mid-their-own
// finally. Enumerating the whole prefix made this assertion nondeterministic. Narrowing to
// the two names this fixture owns (and already deleted in its finally) makes it deterministic.
// ---------------------------------------------------------------------------
nodeTest.test('cleanup: the S02 fixture collections are removed after its lifecycle', async (t) => {
  const url = reachableUrl();
  const client = new QdrantClient({ url });
  const collections = await withNetRetry('getCollections after cleanup', () => client.getCollections());
  const names = (collections.collections || []).map((c) => c.name || c.collection);
  const owned = new Set([COLLECTION, COLLECTION_NOIDX]);
  const leftover = names.filter((n) => typeof n === 'string' && owned.has(n));
  assert.deepStrictEqual(leftover, [], `the S02 fixture must leave no ${COLLECTION} / ${COLLECTION_NOIDX} behind; other slices' gsd_test_* fixtures stay untouched (concurrent suite)`);
});
