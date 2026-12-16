'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Offline contract for the bounded-sync RSS guard (M005/S02-T2, D049 report §7 #5).
// No Qdrant, no embedding, no network except the deliberately unreachable child URL:
//   (i)  isSyncRssOverBudget with process.memoryUsage stubbed: below threshold →
//        false, above → true; malformed env (NaN/empty/absent) → default 2048 MB;
//        '0' is a legal explicit budget (always over); a throwing memoryUsage
//        NEVER blocks the sync (reads as false — never-throw seam);
//   (ii) the child entry with GSD_QDRANT_SYNC_RSS_MAX_MB='0' exits 0 with the skip
//        message on stderr, creates NO lock file, and keeps stdout empty;
//   (iii) the failure branch still logs the peak RSS before exiting (sampler is
//        cleaned up in finally — no lingering handle keeps the child alive).
//
// MEM074: exit code read defensively (code ?? signal ?? null).

const { GSDKnowledgeSync } = require('../src/gsd-qdrant-template.js');

const CHILD = path.join(__dirname, '..', 'src', 'gsd-qdrant-sync-child.js');
const UNREACHABLE_URL = 'http://127.0.0.1:9'; // discard port — connection refused

const MB = 1024 * 1024;

// Minimal offline instance: Object.create pattern from bounded-sync-contract.test.js.
const makeSync = () => Object.create(GSDKnowledgeSync.prototype);

// Run one (i)-style check with a stubbed memoryUsage + env, restoring both after.
function withStubbedRss(rssBytes, envValue, fn) {
  const origMemoryUsage = process.memoryUsage;
  const hadEnv = Object.prototype.hasOwnProperty.call(process.env, 'GSD_QDRANT_SYNC_RSS_MAX_MB');
  const origEnv = process.env.GSD_QDRANT_SYNC_RSS_MAX_MB;
  process.memoryUsage = () => ({ rss: rssBytes });
  if (envValue === undefined) delete process.env.GSD_QDRANT_SYNC_RSS_MAX_MB;
  else process.env.GSD_QDRANT_SYNC_RSS_MAX_MB = envValue;
  try {
    return fn();
  } finally {
    process.memoryUsage = origMemoryUsage;
    if (hadEnv) process.env.GSD_QDRANT_SYNC_RSS_MAX_MB = origEnv;
    else delete process.env.GSD_QDRANT_SYNC_RSS_MAX_MB;
  }
}

test('isSyncRssOverBudget: stubbed memoryUsage under/over threshold', () => {
  const sync = makeSync();
  // 512 MB RSS vs 1024 MB budget → false
  assert.strictEqual(withStubbedRss(512 * MB, '1024', () => sync.isSyncRssOverBudget()), false,
    'RSS below budget must not trip the guard');
  // 3000 MB RSS vs 1024 MB budget → true
  assert.strictEqual(withStubbedRss(3000 * MB, '1024', () => sync.isSyncRssOverBudget()), true,
    'RSS above budget must trip the guard');
});

test('isSyncRssOverBudget: malformed env → default 2048 MB', () => {
  const sync = makeSync();
  // Default budget 2048 MB: 1024 MB under, 3000 MB over — same verdict for
  // every malformed value (garbage, empty, NaN-ish, absent).
  for (const bad of ['abc', '', 'not-a-number', undefined]) {
    assert.strictEqual(withStubbedRss(1024 * MB, bad, () => sync.isSyncRssOverBudget()), false,
      `malformed env ${JSON.stringify(bad)}: 1024 MB under default 2048 must be false`);
    assert.strictEqual(withStubbedRss(3000 * MB, bad, () => sync.isSyncRssOverBudget()), true,
      `malformed env ${JSON.stringify(bad)}: 3000 MB over default 2048 must be true`);
  }
});

test('isSyncRssOverBudget: budget 0 is legal and always fires', () => {
  const sync = makeSync();
  assert.strictEqual(withStubbedRss(1 * MB, '0', () => sync.isSyncRssOverBudget()), true,
    "GSD_QDRANT_SYNC_RSS_MAX_MB='0' must force the guard to fire (explicit budget, not NaN)");
});

test('isSyncRssOverBudget: throwing memoryUsage never blocks the sync (never-throw)', () => {
  const sync = makeSync();
  const origMemoryUsage = process.memoryUsage;
  const hadEnv = Object.prototype.hasOwnProperty.call(process.env, 'GSD_QDRANT_SYNC_RSS_MAX_MB');
  const origEnv = process.env.GSD_QDRANT_SYNC_RSS_MAX_MB;
  process.memoryUsage = () => { throw new Error('memoryUsage unavailable'); };
  delete process.env.GSD_QDRANT_SYNC_RSS_MAX_MB;
  try {
    assert.strictEqual(sync.isSyncRssOverBudget(), false,
      'a guard that cannot read memoryUsage must read as false, not throw');
  } finally {
    process.memoryUsage = origMemoryUsage;
    if (hadEnv) process.env.GSD_QDRANT_SYNC_RSS_MAX_MB = origEnv;
    else delete process.env.GSD_QDRANT_SYNC_RSS_MAX_MB;
  }
});

// ─── Real child spawn (isolated env, unreachable Qdrant, temp fixture) ───────

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-sync-rss-'));
  fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.js'), 'const a = 1;\n', 'utf8');
  return dir;
}

const lockPathFor = (dir) => path.join(dir, '.gsd', '.qdrant-sync.lock');

function runChild(projectDir, env = {}) {
  return new Promise((resolve, reject) => {
    // undefined values are stripped so a test can explicitly REMOVE an inherited
    // knob instead of leaking the host environment into the child.
    const merged = { ...process.env, QDRANT_URL: UNREACHABLE_URL, COLLECTION_NAME: 'gsd_test_s02_rss_contract', GSD_QDRANT_VERBOSE: '1', ...env };
    for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
    const child = spawn(process.execPath, [CHILD, '--project', projectDir], {
      cwd: projectDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: merged,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => { child.kill(); reject(new Error('child timed out')); }, 60000);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // MEM074: read the exit code defensively.
      resolve({ exit: code ?? signal ?? null, stdout, stderr });
    });
  });
}

test('child: RSS budget 0 → exit 0, skip message on stderr, NO lock file, stdout empty', async () => {
  const dir = makeTempProject();
  const { exit, stdout, stderr } = await runChild(dir, { GSD_QDRANT_SYNC_RSS_MAX_MB: '0' });

  // A skipped sync must NOT look like a crash (MEM/S01: contention/skip → exit 0).
  assert.strictEqual(exit, 0, `RSS skip must exit 0, got ${exit}`);
  assert.match(stderr, /\[sync-child\] skip: RSS above budget/, `stderr should carry the skip message: ${stderr}`);
  assert.match(stderr, /deferring to next sync/, `skip message should state deferral: ${stderr}`);
  // stdout purity even on the skip path.
  assert.strictEqual(stdout, '', `stdout must be empty, got: ${JSON.stringify(stdout)}`);
  // The guard fires BEFORE acquireSyncLock — no lock file may ever appear.
  assert.strictEqual(fs.existsSync(lockPathFor(dir)), false,
    'the RSS guard must not take the sync lock');
});

test('child: failure branch still logs peak RSS (sampler cleanup, exit 1 preserved)', async () => {
  const dir = makeTempProject();
  // Default budget (env removed) + unreachable Qdrant → init/sync throws → exit 1
  // with the peak-RSS line logged on stderr BEFORE the process exits.
  const { exit, stdout, stderr } = await runChild(dir, { GSD_QDRANT_SYNC_RSS_MAX_MB: undefined });

  assert.strictEqual(exit, 1, `expected exit 1 on the failure branch, got ${exit}`);
  assert.match(stderr, /\[sync-child\] sync failed/, `stderr should carry the failure: ${stderr}`);
  assert.match(stderr, /\[sync-child\] peak RSS: \d+(\.\d+)? MB/,
    `peak RSS must be logged on the failure branch too: ${stderr}`);
  assert.strictEqual(stdout, '', `stdout must be empty, got: ${JSON.stringify(stdout)}`);
  // Lock lifecycle unchanged from S01: release in finally even on error.
  assert.strictEqual(fs.existsSync(lockPathFor(dir)), false,
    'lock file must be removed after the child exits (release on error)');
});