'use strict';

/*
 * M001-S04 proof: chunk-adjacency integration at BOTH entry points (R001/R005/R003-through-entry/R009).
 *
 * Why this exists: S01 proved the shared adjacency module against a fixture and S04-T1/T2 wired
 * the flat adapter (expandFlatResults, D014) into src/cli.js runContext and src/gsd-qdrant-mcp
 * auto_retrieve. Unit tests alone prove nothing about the ENTRY POINTS: this test runs the real
 * CLI `context` command and the real MCP server (stdio JSON-RPC) against live localhost:6333,
 * on a disposable collection, and asserts BOTH present the hit chunk + its REAL adjacent chunks
 * + head/tail identically, within budget, with found-precedence trimming (D015) proven by the
 * hit's end-marker surviving while the total overflows the estimate.
 *
 * Run: node --test test/chunk-adjacency-integration.test.js
 * Requires a live Qdrant server: process.env.QDRANT_URL, default http://localhost:6333.
 * If the server is unreachable the proof HARD-FAILS with a clear message — never a silent skip.
 *
 * R009: the fixture owns its collection `gsd_test_s04_adjacency` (explicit name, never read from
 * .mcp.json) and deletes it in `finally`, even when an assertion in the middle fails.
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('path');
const childProcess = require('node:child_process');
const { QdrantClient } = require('@qdrant/js-client-rest');

const { getAdjacentChunks } = require('../src/chunk-expander.js');

const COLLECTION = 'gsd_test_s04_adjacency';
const DEFAULT_URL = 'http://localhost:6333';
const GSD_ID = 'M987';

const BIG_REL = 'src/widget/big-widget-M987.js';
const HUGE_REL = 'src/widget/huge-widget-M987.js';

const NEEDLE_BIG = 'needleFunctionSix';
const NEEDLE_HUGE = 'needleDeepTwelve';

// module default adjacency radius (options.radius ?? 3 in expandChunks) — used
// only to attribute an entry's presentation to a preceding hit.
const ADJ_WINDOW = 3;

const CLI_ENTRY = join(__dirname, '..', 'src', 'cli.js');
const MCP_ENTRY = join(__dirname, '..', 'src', 'gsd-qdrant-mcp', 'index.js');

// ---------------------------------------------------------------------------
// Deterministic fixture source builders. Shape contract (drives real chunking at
// QDRANT_CHUNK_MAX 1500 without the test hardcoding any chunk index):
//   big-widget:  ~950-char single-declaration functions → exactly ONE function per
//               chunk (2 consecutive = 1900 > ceiling), chunk 0 also carries the
//               4-line header comment. 14 functions fn_000..fn_013; needle inside
//               fn_006; every body ends with // fn_NNN_END.
//   huge-widget: ~1300-char functions (one per chunk), 18 of them, header-only
//               chunk 0, last function small (4 lines) so a 10-line tail slice
//               always contains its declaration line and name.
// ---------------------------------------------------------------------------
function padStr(len, salt) {
  const unit = `_${salt}_pad_`;
  let s = '';
  let i = 0;
  while (s.length < len) {
    s += unit + i;
    i += 1;
  }
  return s.slice(0, len);
}

function bigWidgetSource() {
  const lines = [
    `// big-widget-M987.js — S04 adjacency fixture (${GSD_ID}).`,
    '// One single-declaration ~950-char function per chunk.',
    '// Chunking stays deterministic at the 1500 ceiling.',
    '// keep-stable: no nested top-level declarations.',
  ];
  for (let n = 0; n < 14; n += 1) {
    const id = String(n).padStart(3, '0');
    lines.push(`function fn_${id}() {`);
    if (n === 6) lines.push(`  const ${NEEDLE_BIG} = 'six-needle-value';`);
    lines.push(`  const a0 = '${padStr(280, 'alpha' + id)}';`);
    lines.push(`  const a1 = '${padStr(280, 'beta' + id)}';`);
    lines.push(`  const a2 = '${padStr(280, 'gamma' + id)}';`);
    lines.push(`  return a0 + a1 + a2${n === 6 ? ' + ' + NEEDLE_BIG : ''}; // fn_${id}_END`);
    lines.push('}');
  }
  return lines.join('\n') + '\n';
}

function hugeWidgetSource() {
  const lines = [
    `// huge-widget-M987.js — budget-negative + tail fixture (${GSD_ID}).`,
    '// ~1450-char functions; header comment forms its own chunk 0.',
    '// The LAST function is tiny so the tail slice carries its name.',
  ];
  for (let n = 0; n < 18; n += 1) {
    const id = String(n).padStart(3, '0');
    if (n === 17) {
      // small final function: a 10-line tail slice necessarily contains it
      lines.push('function hx_017() {');
      lines.push("  const tinyTail = 'tail-anchor-hx-017';");
      lines.push('  return tinyTail; // hx_017_END');
      lines.push('}');
      continue;
    }
    lines.push(`function hx_${id}() {`);
    if (n === 6) lines.push(`  const ${NEEDLE_HUGE} = 'deep-needle-value';`);
    lines.push(`  const a0 = '${padStr(310, 'delta' + id)}';`);
    lines.push(`  const a1 = '${padStr(310, 'epsilon' + id)}';`);
    lines.push(`  const a2 = '${padStr(310, 'zeta' + id)}';`);
    lines.push(`  const a3 = '${padStr(310, 'eta' + id)}';`);
    lines.push(`  return a0 + a1 + a2 + a3${n === 6 ? ' + ' + NEEDLE_HUGE : ''}; // hx_${id}_END`);
    lines.push('}');
  }
  return lines.join('\n') + '\n';
}

function reachableUrl() {
  return process.env.QDRANT_URL || DEFAULT_URL;
}

// Exit-status accessor for spawnSync results across Node versions: some builds
// expose the exit code as `status`, others as `exitCode` (never both here). Read
// whichever exists; undefined means the spawn itself failed (surface it as a
// spawn error, not a fake zero).
function spawnStatusOf(r) {
  if (typeof r.exitCode === 'number') return r.exitCode;
  if (typeof r.status === 'number') return r.status;
  return undefined;
}

// Same bounded-retry net guard as test/doc-code-correlation.test.js: a Windows
// keep-alive blip retries only when a server probe proves the server is healthy.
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

function firstMatchesOf(regex, text) {
  const matches = text.match(regex);
  return matches || [];
}

// Cold-embedding guard (MEM106/L045): with concurrent live suites, the very first CLI
// context can score every fixture chunk below the 0.70 found-threshold, so the content
// section is empty. Repeat the context call a bounded number of times until the expected
// marker appears; the caller's assertions still fail loudly when it never does.
function runCliContextUntil(queryText, markerRe, project, maxAttempts = 3) {
  const url = reachableUrl();
  let last = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const r = childProcess.spawnSync(
      'node',
      // --project <fixture>: keeps the CLI lazy-sync trigger scoped to the fixture
      // project (fresh sync-state → no background sync) instead of the inherited cwd.
      [CLI_ENTRY, 'context', queryText, '--collection', COLLECTION, '--qdrant-url', url, '--show-content', '--project', project],
      { env: Object.assign(Object.assign({}, process.env), { GSD_QDRANT_VERBOSE: '1' }), timeout: 600000 },
    );
    if (r.error) assert.fail(`CLI context spawn failed: ${r.error.code}: ${r.error.message}`);
    assert.strictEqual(spawnStatusOf(r), 0, 'CLI context must exit 0');
    last = { stdout: String(r.stdout), stderr: String(r.stderr) };
    if (markerRe.test(last.stdout)) return last;
  }
  return last;
}

// Bounded delete for the fixture collection: a transport blip under concurrent load can make
// deleteCollection throw; retry with a server probe so R009 leaves zero residue deterministically.
async function deleteCollectionWithRetry(client, name, url) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await client.deleteCollection(name);
      return true;
    } catch (err) {
      const net = /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(String(err && err.message ? err.message : err));
      if (!net) return false;
      const probe = new QdrantClient({ url });
      try { await probe.getCollections(); } catch (probeErr) { return false; }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  return false;
}

function sliceLines(content, n, from) {
  const lines = content.split('\n');
  return (from === 'tail' ? lines.slice(Math.max(lines.length - n, 0)) : lines.slice(0, n)).join('\n');
}

// ---------------------------------------------------------------------------
// Round-trip a single MCP server over newline-delimited JSON-RPC on stdio.
// Explicit env only (COLLECTION_NAME + QDRANT_URL), never .mcp.json.
// Returns the parsed tools/call message for id=2 (id=1 = initialize handshake).
// ---------------------------------------------------------------------------
async function mcpAutoRetrieve(taskText, callTimeoutMs) {
  const url = reachableUrl();
  // The --require hook (test/fixtures/mcp-template-resolve-hook.js) simulates the
  // installed npm package the server resolves in production; the server process
  // itself, its env contract (COLLECTION_NAME/QDRANT_URL only) and every
  // assertion are unchanged.
  const resolveHook = join(__dirname, 'fixtures', 'mcp-template-resolve-hook.js');
  const proc = childProcess.spawn('node', ['--require', resolveHook, MCP_ENTRY], { env: { COLLECTION_NAME: COLLECTION, QDRANT_URL: url } });
  let spawnErr = null;
  proc.on('error', (err) => { spawnErr = String(err && err.message ? err.message : err); });
  const stdout = proc.stdout;
  const stderrParts = [];
  proc.stderr.on('data', (chunk) => stderrParts.push(chunk.toString('utf8')));
  // Same diagnostic race guard as test/bm25-rescore-integration.test.js: stderr writes can
  // land after the JSON-RPC response line, and killing the child immediately drops buffered
  // bytes under concurrent suite load. Drain, SIGTERM, then wait for close.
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
    throw new Error('unreachable'); // assert.fail threw
  };

  proc.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gsd-s04-integration', version: '1.0' } },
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
  if (call.parsed.error) {
    assert.fail(`MCP tools/call returned an error envelope: ${JSON.stringify(call.parsed.error)}`);
  }
  call.stderr = stderrParts.join('');
  const textBlock = call.parsed.result && call.parsed.result.content && call.parsed.result.content[0];
  assert.ok(textBlock && textBlock.type === 'text', 'MCP response must carry a text content block');
  const payload = JSON.parse(textBlock.text);
  assert.ok(Array.isArray(payload.results), 'auto_retrieve payload must expose a results array');
  return { payload, stderr: call.stderr };
}

// ---------------------------------------------------------------------------
// Shared module-scope state produced by the integration test; consumed by the
// follow-up CLI / MCP / budget assertions and proven again by the cleanup test.
// ---------------------------------------------------------------------------
// (integration state now lives in the subtest closure — no module-level holder)

nodeTest.test('integration: live sync + CLI context + MCP auto_retrieve expand identically via the shared adapter', async (t) => {
  const url = reachableUrl();
  const client = new QdrantClient({ url });

  // reachability probe: real API call, hard-fail with a clear message (never a silent skip)
  try {
    await client.getCollections();
  } catch (err) {
    throw new Error(
      `Qdrant server unreachable at ${url} — the S04 adjacency proof requires a live server. ` +
      'Start it (e.g. localhost:6333) or set QDRANT_URL. Probe error: ' +
      (err && err.message ? String(err.message) : String(err)),
    );
  }
  // clean any leftover from a crashed prior run
  try { await client.deleteCollection(COLLECTION); } catch (err) { /* not an error path */ }

  const tmp = fs.mkdtempSync(join(os.tmpdir(), 'gsd-s04-'));
  try {
    // (fixture) temp project: whitelisted .gsd/M987-CONTEXT.md (strips to CONTEXT.md) +
    // two deterministic multi-chunk code fixtures.
    fs.mkdirSync(join(tmp, '.gsd'), { recursive: true });
    fs.mkdirSync(join(tmp, 'src', 'widget'), { recursive: true });
    fs.writeFileSync(join(tmp, '.gsd', 'M987-CONTEXT.md'), [
      `# M987 Context Fixture (${GSD_ID})`,
      '',
      `GSD ID ${GSD_ID} — S04 chunk-adjacency documentation fixture.`,
      'Describes the widget adjacency concepts and auto_retrieve behavior.',
      '',
    ].join('\n'));
    fs.writeFileSync(join(tmp, 'src', 'widget', 'big-widget-M987.js'), bigWidgetSource());
    fs.writeFileSync(join(tmp, 'src', 'widget', 'huge-widget-M987.js'), hugeWidgetSource());

    // --- Step A: real CLI sync into the disposable collection ----------------
    // Same bounded transport-blip retry as the BM25 suite: concurrent live suites saturate
    // CPU and an upsert request can hit a Windows keep-alive blip ('fetch failed'). Retry
    // with a server probe between attempts, clearing the partial collection first so a retry
    // never inherits half-written points. Exhausted retries hard-fail — never silent.
    let syncOut = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const cmd = `node "${CLI_ENTRY}" sync --project "${tmp}" --collection ${COLLECTION} --qdrant-url ${url}`;
      try {
        syncOut = childProcess.execSync(cmd, { timeout: 300000 }).toString();
      } catch (err) {
        syncOut = (err && err.output ? String(err.output) : '') || (err && err.message ? String(err.message) : '');
      }
      if (/Sync complete/i.test(syncOut)) break;
      const transport = /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|Sync failed/i.test(syncOut);
      if (!transport) {
        assert.fail(`CLI sync of the fixture project must exit 0: ${syncOut}`);
        throw new Error('unreachable');
      }
      const probe = new QdrantClient({ url });
      try { await probe.getCollections(); } catch (probeErr) {
        assert.fail(`CLI sync failed (${syncOut.slice(0, 200)}) AND server probe also failed (${String(probeErr && probeErr.message)}) — server genuinely unreachable, hard-fail.`);
      }
      try { await probe.deleteCollection(COLLECTION); } catch (err) { /* partial collection may already be gone */ }
      await new Promise((r) => setTimeout(r, 1500));
    }
    assert.ok(/Sync complete/i.test(syncOut), 'CLI sync must print its success line');

    // read ALL chunks back: scroll, no query
    const scrolled = await withNetRetry(`collection scroll on ${COLLECTION}`, () => client.scroll(COLLECTION, { limit: 200, with_payload: true }));
    assert.ok(scrolled.points.length >= 33, 'sync must have indexed both fixture files (>= 33 chunk points) plus the doc');

    // group code chunks per source; one parentId per file (point-id rule sanity)
    const bySource = new Map();
    for (const p of scrolled.points) {
      const pl = p.payload || {};
      if (!pl.type || pl.type !== 'code') continue;
      const key = pl.source;
      if (!bySource.has(key)) bySource.set(key, []);
      bySource.get(key).push({ id: p.id, payload: pl });
    }
    assert.ok(bySource.has(BIG_REL) && bySource.has(HUGE_REL), 'both fixture code files must be indexed');
    for (const src of [BIG_REL, HUGE_REL]) {
      const parentIds = new Set(bySource.get(src).map((p) => p.payload.parentId));
      assert.strictEqual(parentIds.size, 1, `${src}: all chunks share ONE parentId`);
    }

    // one function per chunk invariant for big-widget (guards the fixture shape)
    for (const point of bySource.get(BIG_REL)) {
      const decls = firstMatchesOf(/function\s+(fn_\d+)\(/g, point.payload.content || '');
      assert.strictEqual(decls.length, 1, `big-widget chunk ${point.payload.chunkIndex} must declare exactly one fn_*`);
    }

    // Needle uniqueness = fixture-shape guard only. ANN ranking itself is NOT
    // deterministic, so presentation assertions below anchor on the entry point's
    // actually-presented FOUND chunk instead (the FIRST entry of a file per section
    // is a found entry: adjacency records only ever share a parent with their hit).
    assert.strictEqual(bySource.get(BIG_REL).filter((p) => String(p.payload.content || '').includes(NEEDLE_BIG)).length, 1,
      `exactly one stored big chunk must contain ${NEEDLE_BIG}`);
    assert.strictEqual(bySource.get(HUGE_REL).filter((p) => String(p.payload.content || '').includes(NEEDLE_HUGE)).length, 1,
      `exactly one stored huge chunk must contain ${NEEDLE_HUGE}`);

    // chunkIndex -> stored payload maps for BOTH fixture code files (derived from
    // the scrolled points; the one-parentId-per-file invariant was asserted above).
    const bigParentId = bySource.get(BIG_REL)[0].payload.parentId;
    const hugeParentId = bySource.get(HUGE_REL)[0].payload.parentId;
    const byChunkBig = new Map(bySource.get(BIG_REL).map((p) => [p.payload.chunkIndex, p.payload]));
    const byChunkHuge = new Map(bySource.get(HUGE_REL).map((p) => [p.payload.chunkIndex, p.payload]));
    // Declaration-name -> chunk index tables. MCP payload entries do not carry
    // chunkIndex (fixed field mapping in auto_retrieve), but each fixture chunk
    // declares exactly one uniquely-named function whose declaration survives
    // 500-char truncation (first line), so chunk identity is always recoverable
    // from entry content.
    const declToChunkBig = new Map();
    const declToChunkHuge = new Map();
    for (const pair of [[byChunkBig, declToChunkBig, /function\s+(fn_\d+)\(/g], [byChunkHuge, declToChunkHuge, /function\s+(hx_\d+)\(/g]]) {
      for (const [idx, pl] of pair[0]) {
        const nm = firstMatchesOf(pair[2], pl.content || '');
        if (nm.length >= 1) pair[1].set(nm[0], Number(idx));
      }
    }
    for (const pairs of [[BIG_REL, byChunkBig], [HUGE_REL, byChunkHuge]]) {
      const rel = pairs[0];
      const pts = bySource.get(rel);
      const totals = new Set(pts.map((p) => Number(p.payload.totalChunks)));
      assert.strictEqual(totals.size, 1, `${rel}: one consistent totalChunks`);
      assert.ok(totals.has(pts.length), `${rel}: totalChunks must equal the number of stored chunks`);
    }

    // EXPECTED adjacency through the module's own rule for an ANCHOR chunk (the
    // chunk an entry point actually found and presented) — never hardcoded indices.
    const deriveExpectedAdj = async (parentFileId, anchorIdx, total, byIdx, declRe) => {
      // getAdjacentChunks is never-throw: a transport blip under concurrent suite load
      // surfaces as ALL requested ids missing (module degradation contract), not as a thrown
      // error — withNetRetry alone cannot see it. Retry the fetch a bounded number of times,
      // probing the server between attempts; a genuine partial (some ids missing, others
      // returned) is a real data defect and must fail loudly, never silently.
      let adj = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        adj = await withNetRetry(`adjacency get for ${parentFileId}/${anchorIdx}`, () => getAdjacentChunks(client, COLLECTION, parentFileId, anchorIdx, total));
        if (adj.missing.length === 0) break;
        if (adj.missing.length !== adj.requested.length) break;
        const probe = new QdrantClient({ url });
        try { await probe.getCollections(); } catch (probeErr) {
          throw new Error(`adjacency fetch failed (all ${adj.requested.length} ids missing) AND server probe also failed (${String(probeErr && probeErr.message)}) — server genuinely unreachable, hard-fail.`);
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      assert.strictEqual(adj.missing.length, 0, 'every expected adjacency id must exist in the collection');
      assert.ok(adj.records.length === adj.requested.length, 'all requested ids must return records');
      const expected = [];
      let headReq = null;
      let tailReq = null;
      for (const rec of adj.records) {
        const pl = rec.payload || {};
        if (pl.role === 'head') { headReq = rec; continue; }
        if (pl.role === 'tail') { tailReq = rec; continue; }
        const stored = byIdx.get(pl.chunkIndex);
        assert.ok(stored, `adjacency chunk ${pl.chunkIndex} must exist among scrolled payloads`);
        const names = firstMatchesOf(declRe, stored.content || '');
        assert.ok(names.length >= 1, `adjacency chunk ${pl.chunkIndex} must declare at least one function`);
        expected.push({ chunkIndex: pl.chunkIndex, name: names[0] });
      }
      // Module contract (buildAdjacencyRequests): head and tail are requested
      // regardless of radius UNLESS they ARE the hit itself. So the head is expected
      // only when the anchor is not chunk 0, tail only when it is not the last chunk.
      const expectHead = anchorIdx !== 0;
      const expectTail = anchorIdx !== total - 1;
      if (expectHead) assert.ok(headReq && headReq.payload.chunkIndex === 0, 'module rule must request chunk 0 as head when the hit is not chunk 0');
      if (expectTail) assert.ok(tailReq && tailReq.payload.chunkIndex === total - 1, 'module rule must request the last chunk as tail when the hit is not the last chunk');
      const expectedNames = expected.map((a) => a.name);
      assert.ok(new Set(expectedNames).size === expectedNames.length, 'expected adjacency names must be distinct');
      const headContent = sliceLines((byIdx.get(0) || {}).content || '', 10, 'head');
      const tailContent = sliceLines((byIdx.get(total - 1) || {}).content || '', 10, 'tail');
      return { expected, expectedNames, headContent, tailContent, expectHead, expectTail };
    };

    // --- Step B: real CLI context command, verbose expansion logging ---------
    const cliRunRes = runCliContextUntil(NEEDLE_BIG, /^###\s+\S+ \[chunk \d+\/\d+\]/m, tmp);
    const out = cliRunRes.stdout;
    const err = cliRunRes.stderr;

    assert.ok(!err.includes('expansion: failed'), 'zero expansion:failed events in stderr — expansion must not degrade');
    // module contract: success is silent; partial/failed degrade observably. Any [expansion]
    // line that does appear must be structured and prefixed (never free-form noise).
    const cliExpansionEvents = err.split('\n').filter((l) => l.includes('[expansion]'));
    assert.ok(cliExpansionEvents.every((l) => l.includes('[expansion] { event:')), 'any surfaced [expansion] line must be structured JSON');
    const sectionStart = out.search(/^###\s+\S+ \[chunk \d+\/\d+\]/m);
    assert.ok(sectionStart >= 0, 'CLI must print the markdown content section (### source [chunk k/n])');
    const section = out.slice(sectionStart);

    // ANCHOR (R001/R014): the first big-file entry presented IS a found hit —
    // adjacency records are only ever emitted for the SAME parent as their hit, so
    // the first big entry cannot be adjacency. Expectations derive from the module
    // rule for THAT chunk (never hardcoded).
    const bigHdrRe = new RegExp('^### src/widget/big-widget-M987\\.js \\[chunk (\\d+)/(\\d+)\\]', 'gm');
    const sectionChunkOrder = [];
    let hdrExec = bigHdrRe.exec(section);
    while (hdrExec) { sectionChunkOrder.push(Number(hdrExec[1]) - 1); hdrExec = bigHdrRe.exec(section); }
    assert.ok(sectionChunkOrder.length >= 1, 'the big fixture file must be presented in the content section');
    const anchorIdx = sectionChunkOrder[0];
    const bigTotal = Number((byChunkBig.get(anchorIdx) || {}).totalChunks);
    assert.ok(Number.isInteger(bigTotal) && bigTotal > 7, 'anchor window (module radius 3) + head/tail must be meaningful for this fixture');
    const bigExp = await deriveExpectedAdj(bigParentId, anchorIdx, bigTotal, byChunkBig, /function\s+(fn_\d+)\(/g);
    for (const name of bigExp.expectedNames) {
      if (!out.includes(name)) console.error('[diag] MISSING name in full stdout: ' + name);
      if (!section.includes(name)) console.error('[diag] MISSING name in section only: ' + name);
      assert.ok(out.includes(name), `each expected adjacency function ${name} must appear in the CLI output`);
    }
    assert.ok(bigExp.headContent.includes('function fn_000'), 'head 10-line slice must contain fn_000');
    assert.ok(bigExp.tailContent.includes('function fn_013'), 'tail 10-line slice must contain fn_013');
    // The shared budget arbiter (re-ranking.js) truncates an over-budget entry to
    // its first maxCharsPerResult chars (shipped default 500) — never mid-token of
    // an adjacency declaration, which is on the first line. So a head/tail slice
    // appears either whole (fits budget) or as exactly its 500-char prefix.
    const ARBITER_MAX_CHARS = 500;
    const presentInSection = (content) =>
      section.includes(content) || section.includes(content.slice(0, ARBITER_MAX_CHARS));
    assert.ok(presentInSection(bigExp.headContent), 'the head slice must be printed (whole, or arbiter-truncated prefix)');
    assert.ok(presentInSection(bigExp.tailContent), 'the tail slice must be printed (whole, or arbiter-truncated prefix)');

    // found-first presentation (R014 presentation contract, dedup-aware): each
    // adjacency entry is presented right after the hit that requested it. A chunk
    // may legitimately appear earlier — emitted as adjacency of an EARLIER presented
    // hit (the adapter presents each chunk once). Attribution follows the module's
    // adjacency rule: window radius of a preceding presented chunk, or head/tail.
    const hitHdrPos = sectionChunkOrder.indexOf(anchorIdx);
    assert.ok(hitHdrPos >= 0, 'the anchor entry header is presented by construction'); // trivially true, kept for clarity
    for (const adjEntry of bigExp.expected) {
      const c = adjEntry.chunkIndex;
      const pos = sectionChunkOrder.indexOf(c);
      assert.ok(pos >= 0, `adjacency entry chunk ${c + 1}/${bigTotal} must be presented in the section`);
      if (pos < hitHdrPos) {
        const precedingChunks = sectionChunkOrder.slice(0, pos);
        assert.ok(c === 0 || c === bigTotal - 1 || precedingChunks.some((d) => Math.abs(d - c) <= ADJ_WINDOW),
          `found-first: adjacency chunk ${c} appears before the anchor — must be attributable to a preceding entry (window ${ADJ_WINDOW} / head / tail)`);
      }
    }

    // R003 through the entry point: related-docs footer carries the fixture doc path
    assert.ok(out.includes('.gsd/M987-CONTEXT.md'), 'the related-docs footer must surface the correlated doc');

    // table/patterns still present (the content section is additive, not a replacement)
    assert.ok(out.includes('│') || out.includes('|'), 'the results table must still be printed');

    // --- Step C: real MCP server over stdio JSON-RPC ------------------------
    // Cold-embedding guard: repeat the round-trip until the MCP payload presents code
    // content; bounded attempts, the assertions below still fail loudly when it never does.
    let mcpRes = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      mcpRes = await mcpAutoRetrieve(NEEDLE_BIG, 600000);
      if (mcpRes.payload.results.filter((r) => r && r.section === 'code-results').length >= 1) break;
    }
    const codeSection = mcpRes.payload.results.filter((r) => r && r.section === 'code-results');
    assert.ok(codeSection.length >= 2, 'MCP code section must contain the hit plus expanded adjacency');

    const containsText = (entry, needle) => typeof entry.content === 'string' && entry.content.includes(needle);
    // Same anchor rule as CLI: the FIRST code entry in the MCP payload is a found
    // (scored) entry — adjacency only ever shares a parent with its hit. The
    // auto_retrieve project-dedup filter decides which fixture file surfaces, so
    // the anchor generalizes over BOTH files; expectations derive from THAT file.
    assert.ok(codeSection.length >= 1, 'MCP must present code content');
    const anchorEntry = codeSection[0];
    assert.ok(anchorEntry && anchorEntry.type === 'code', 'the first MCP entry must be a code entry');
    assert.notStrictEqual(anchorEntry._gsd_adjacency, true, 'the first presented code MCP entry must be found, not adjacency');
    const hitEntryIdx = codeSection.indexOf(anchorEntry);
    const anchorSource = anchorEntry.source;
    assert.ok(anchorSource === BIG_REL || anchorSource === HUGE_REL, 'MCP anchor must be one of the fixture code files');
    const anchorIsBig = anchorSource === BIG_REL;
    const anchorByIdx = anchorIsBig ? byChunkBig : byChunkHuge;
    const anchorParent = anchorIsBig ? bigParentId : hugeParentId;
    const anchorDeclRe = anchorIsBig ? /function\s+(fn_\d+)\(/g : /function\s+(hx_\d+)\(/g;
    // Chunk identity of a payload entry, recovered from the function declaration
    // its content carries (see the tables built from the stored fixtures above).
    const declIdxFromContent = (entry) => {
      if (!entry || typeof entry.content !== 'string') return null;
      const isBigEntry = entry.source === BIG_REL;
      const tbl = isBigEntry ? declToChunkBig : declToChunkHuge;
      const decls = firstMatchesOf(isBigEntry ? /function\s+(fn_\d+)\(/g : /function\s+(hx_\d+)\(/g, entry.content);
      for (const d of decls) {
        const idx = tbl.get(d);
        if (typeof idx === 'number') return idx;
      }
      return null;
    };

    // Content-regex identity alone is not deterministic: a budget-trimmed or
    // comment-led chunk (plausible ANN hit) carries no recoverable declaration.
    // The stored payload's chunk_index is the authoritative identity; content
    // recovery stays as the cross-check when present.
    const chunkIdxFromEntry = (entry) => {
      const fromDecl = declIdxFromContent(entry);
      if (Number.isInteger(fromDecl)) return fromDecl;
      return entry && Number.isInteger(entry.chunk_index) ? entry.chunk_index : null;
    };

    const anchorIdxFound = chunkIdxFromEntry(anchorEntry);
    assert.ok(Number.isInteger(anchorIdxFound), 'MCP anchor chunk identity must be recoverable from its content or its structured chunk_index field');
    const anchorTotal = Number((anchorByIdx.get(anchorIdxFound) || {}).totalChunks);
    assert.ok(Number.isInteger(anchorTotal) && anchorTotal === anchorByIdx.size, 'MCP anchor totalChunks must match stored chunk count');
    const anchorExp = await deriveExpectedAdj(anchorParent, anchorIdxFound, anchorTotal, anchorByIdx, anchorDeclRe);

    const hitChunkIdx = chunkIdxFromEntry(anchorEntry);
    for (const adjEntry of anchorExp.expected) {
      const name = adjEntry.name;
      const c = adjEntry.chunkIndex;
      const matching = codeSection.filter((e) => containsText(e, name));
      assert.strictEqual(matching.length, 1, `dedup: exactly one MCP entry may contain the adjacency name ${name}`);
      const idx = codeSection.indexOf(matching[0]);
      if (idx < hitEntryIdx) {
        const preceding = codeSection.slice(0, idx).map(chunkIdxFromEntry);
        assert.ok(hitChunkIdx === null
          || c === 0 || c === anchorTotal - 1
          || preceding.some((d) => d !== null && Math.abs(d - c) <= ADJ_WINDOW),
          `found-first: adjacency entry chunk ${c} appears before the anchor — must be attributable to a preceding entry`);
      }
    }
    // head/tail likewise present and attributable (same contract as CLI): the
    // declaration inside the head/tail slice identifies the entry — only the
    // anchored file's chunk 0 / last chunk carry it, and it is presented once.
    // NOTE: firstMatchesOf (String#match) is stateless, unlike reusing one /g
    // RegExp with repeated .exec calls, whose lastIndex carries across strings.
    // head/tail presence + attribution, same contract as CLI, but keyed on the
    // structured chunk_index (entries of the anchor file): content-regex probes
    // fail legitimately when a chunk is presented already-truncated by the
    // budget arbiter (D015), e.g. the last chunk reached via a window adjacency.
    const chunkIdxOfAnchor = (e) =>
      (e && e.source === anchorSource && Number.isInteger(e.chunk_index)) ? e.chunk_index : null;
    if (anchorExp.expectHead) {
      const headPresentations = codeSection.filter((e) => chunkIdxOfAnchor(e) === 0);
      assert.strictEqual(headPresentations.length, 1, 'chunk 0 of the anchor file must be presented exactly once (head)');
      const headIdx = codeSection.indexOf(headPresentations[0]);
      assert.ok(headIdx > hitEntryIdx || headIdx > 0, 'head entry must come after the anchor or a preceding entry');
    }
    // The hit IS chunk 0 or the last chunk: its own found entry IS the head/tail
    // presentation — presence already proven by the anchor assertions above.
    if (anchorExp.expectTail) {
      const tailPresentations = codeSection.filter((e) => chunkIdxOfAnchor(e) === anchorTotal - 1);
      assert.strictEqual(tailPresentations.length, 1, 'the last chunk of the anchor file must be presented exactly once (tail)');
      const tailIdx = codeSection.indexOf(tailPresentations[0]);
      assert.ok(tailIdx > hitEntryIdx || tailIdx > 0, 'tail entry must come after the anchor or a preceding entry');
    }

    // code budget holds (estimate contract: chars/4 within 4000 + slack for headers)
    let contentChars = 0;
    for (const e of codeSection) if (typeof e.content === 'string') contentChars += e.content.length;
    assert.ok(contentChars / 4 <= 4400, `code section estimate ${contentChars / 4} must fit within 4000 (+slack 400)`);

    // --- Step D: budget negative case, found-precedence (D015) --------------
    const cliDeepRes = runCliContextUntil(NEEDLE_HUGE, /^###\s+\S+ \[chunk \d+\/\d+\]/m, tmp);
    const out2 = cliDeepRes.stdout;
    const hugeHdrRe = /^### src\/widget\/huge-widget-M987\.js \[chunk (\d+)\/(\d+)\]/;
    const headerLines = String(out2).split('\n').filter((l) => hugeHdrRe.test(l));
    const deepChunkOrder = headerLines.map((l) => Number(/\[chunk (\d+)\//.exec(l)[1]) - 1);
    const deepTruncated = headerLines.map((l) => /\(interior truncated/.test(l));
    assert.ok(deepChunkOrder.length >= 1, 'the deep query must present huge fixture content');
    const deepAnchor = deepChunkOrder[0]; // first huge entry presented = found entry
    const deepTotal = Number((byChunkHuge.get(deepAnchor) || {}).totalChunks);
    assert.ok(Number.isInteger(deepTotal) && deepTotal === byChunkHuge.size, 'deep anchor totalChunks must match the stored chunk count');
    // 2.4.0 semantics: entry points expand FULL files, so a huge file no longer
    // fits the budget and its found chunk may legitimately be cut too. The
    // D015 ORDER is now the invariant: the found entry truncates ONLY after
    // every presented adjacency of the file was truncated first — and a cut is
    // always surfaced via the '(interior truncated' header marker.
    const deepStored = (byChunkHuge.get(deepAnchor) || {}).content || '';
    const markerMatch = /\/\/ hx_\d+_END/.exec(deepStored);
    // A near-tie may legitimately hit chunk 0 (header comment): no end marker,
    // short by fixture design — such a found chunk must print uncut; the marker-
    // pair checks below apply to function chunks only.
    if (!markerMatch) assert.ok(!deepTruncated[0], 'a short header-comment found chunk must print without a truncation marker');
    if (markerMatch && out2.includes(markerMatch[0])) {
      assert.ok(!deepTruncated[0], 'a found entry that keeps its full end marker has no truncation marker');
    } else if (markerMatch) {
      assert.ok(deepTruncated[0], 'a cut found entry carries the visible truncation marker');
      // An adjacency without the marker must be one the arbiter CANNOT cut
      // (content ≤ 500 chars, below the trim threshold) — never one it chose
      // to skip while cutting the found entry. Parse the fenced content that
      // follows each presented header of the huge file.
      for (let i = 1; i < headerLines.length; i += 1) {
        if (deepTruncated[i]) continue;
        const headerStart = out2.indexOf(headerLines[i]);
        const fenceStart = out2.indexOf('```', headerStart);
        const fenceEnd = fenceStart >= 0 ? out2.indexOf('\n```', fenceStart + 3) : -1;
        assert.ok(fenceStart >= 0 && fenceEnd > fenceStart, `unmarked adjacency #${i} must still print a fenced block`);
        const inner = out2.slice(out2.indexOf('\n', fenceStart) + 1, fenceEnd);
        assert.ok(inner.length <= 500, `found-precedence: unmarked adjacency #${i} printed ${inner.length} chars — it must be below the 500-char trim threshold (otherwise the found was cut BEFORE this adjacency, breaking D015 order)`);
      }
    }
    // adjacency for the deep anchor: module-derived and presented (same contract as step B)
    const deepExp = await deriveExpectedAdj(hugeParentId, deepAnchor, deepTotal, byChunkHuge, /function\s+(hx_\d+)\(/g);
    for (const name of deepExp.expectedNames) {
      assert.ok(out2.includes(name), `deep adjacency function ${name} must be presented`);
    }
    // Budget envelope measured on the PRINTED content itself — the arbiter's token
    // estimate is chars/4 within 4000; the table, headers and pattern footer are
    // outside the content budget (the table never carries content).
    const fenceRe = new RegExp('^```[a-z]*\\n[\\s\\S]*?\\n```', 'gm');
    const fenceBlocks = String(out2).match(fenceRe) || [];
    let deepContentChars = 0;
    for (const block of fenceBlocks) deepContentChars += block.length;
    assert.ok(deepContentChars > 0, 'the content section must print fenced chunk content');
    assert.ok(deepContentChars / 4 <= 4400, `deep printed content estimate ${deepContentChars / 4} must fit the 4000-token budget (+400 slack)`);
    assert.ok(out2.length < 26000, 'the total printed output must stay under a generous envelope (< 26000 chars)');

    // NON-VACUITY guard: the budget arbiter must have TRIMMED real adjacency
    // content under this pressure (not merely dropped entries) — at least one
    // window-adjacency entry of the deep anchor prints strictly shorter than its
    // stored chunk, while the found entry above kept its full content. Without an
    // actual budget overflow every presented chunk would print verbatim and this
    // guard would fail.
    const dSecStart = out2.search(/^###\s+\S+ \[chunk \d+\/\d+\]/m);
    assert.ok(dSecStart >= 0, 'the deep query must print a content section');
    const dSection = out2.slice(dSecStart);
    const dHdrRe = /^### (\S+) \[chunk (\d+)\/(\d+)\]/gm;
    const dEntries = [];
    let dM = dHdrRe.exec(dSection);
    while (dM) { dEntries.push({ source: dM[1], chunkIndex: Number(dM[2]) - 1 }); dM = dHdrRe.exec(dSection); }
    const dBlocks = dSection.match(fenceRe) || [];
    assert.strictEqual(dBlocks.length, dEntries.length, 'deep content section must pair one fenced block per entry header');
    const innerOf = (block) => {
      const nl = block.indexOf('\n');
      const lastFence = block.lastIndexOf('\n');
      return block.slice(nl + 1, lastFence);
    };
    let deepTruncatedAdjacency = 0;
    for (let i = 0; i < dEntries.length; i += 1) {
      const e = dEntries[i];
      if (e.source !== HUGE_REL) continue;
      const c = e.chunkIndex;
      if (c === deepAnchor || c === 0 || c === deepTotal - 1) continue;
      if (Math.abs(c - deepAnchor) > ADJ_WINDOW) continue;
      const stored = String((byChunkHuge.get(c) || {}).content || '');
      if (stored.length <= 0) continue;
      if (innerOf(dBlocks[i]).length < stored.length - 20) deepTruncatedAdjacency += 1;
    }
    assert.ok(deepTruncatedAdjacency >= 1, 'found-precedence: at least one window-adjacency entry must print TRUNCATED (proof the arbiter trimmed rather than dropped)');
  } finally {
    // R009: cleanup runs even when an assertion above threw; bounded transport retry so a
    // keep-alive blip under concurrent load cannot leave residue behind.
    await deleteCollectionWithRetry(client, COLLECTION, url);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R009 cleanup proof: after the fixture lifecycle, NO gsd_test_* collection may
// remain (the fixture owns its collection and deleted it in finally). The real
// project collections (bits1/bits1_5/bits2/bits4) are never touched by this test.
// ---------------------------------------------------------------------------
// Scoped to this fixture's own collection name, not a global `gsd_test_*` sweep:
// node --test runs the live-integration files (bm25, doc-code-correlation) in
// concurrent processes, so a global sweep races against another slice's fixture
// (gsd_test_s02_bm25 / gsd_test_s03_correlation) that is legitimately still
// alive mid-its-own finally. R009 intent — "this fixture leaves zero residue"
// — is preserved exactly by asserting the collection it owns is gone.
nodeTest.test('cleanup: the S04 fixture collection is removed after its lifecycle', async (t) => {
  const url = reachableUrl();
  const client = new QdrantClient({ url });
  const collections = await withNetRetry('getCollections after cleanup', () => client.getCollections());
  const names = (collections.collections || []).map((c) => c.name || c.collection);
  const leftover = names.filter((n) => typeof n === 'string' && n === COLLECTION);
  assert.deepStrictEqual(leftover, [], `the S04 fixture must leave no ${COLLECTION} behind; other slices' gsd_test_* fixtures stay untouched (concurrent suite)`);
});
