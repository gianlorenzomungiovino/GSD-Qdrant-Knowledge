'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Offline contract for the isolated sync child entry (M005/S01-T1, D048/MEM155).
// No Qdrant, no embedding: the child runs against an UNREACHABLE QDRANT_URL so the
// failure path is the network one. What we assert is the lock lifecycle and the
// stdout purity contract:
//   (a) unreachable Qdrant + temp project  -> non-zero exit, lock file REMOVED
//       (release also on error), stdout empty;
//   (b) lock pre-held by a live pid        -> child exits 0 without syncing and
//       does not touch someone else's lock, stdout empty;
//   (c) stdout is empty in BOTH cases (the child logs exclusively to stderr).
//
// MEM074: exit code is read defensively (status ?? code ?? exitCode) from the
// 'close' event; MEM078: collect output via stream 'data' listeners.

const CHILD = path.join(__dirname, '..', 'src', 'gsd-qdrant-sync-child.js');
const UNREACHABLE_URL = 'http://127.0.0.1:9'; // discard port — connection refused

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-sync-child-'));
  fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.js'), 'const a = 1;\n', 'utf8');
  return dir;
}

const lockPathFor = (dir) => path.join(dir, '.gsd', '.qdrant-sync.lock');

// Spawn the child entry, capture stdout/stderr, resolve defensively with exit code.
function runChild(projectDir, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, '--project', projectDir], {
      cwd: projectDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        QDRANT_URL: UNREACHABLE_URL,
        COLLECTION_NAME: 'gsd_test_s01_contract',
        GSD_QDRANT_VERBOSE: '1',
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => { child.kill(); reject(new Error('child timed out')); }, 60000);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // MEM074: node v22 exposes the code on `status` in some paths; read defensively.
      resolve({ exit: code ?? signal ?? null, stdout, stderr });
    });
  });
}

test('child: unreachable Qdrant → non-zero exit, lock released on error, stdout empty', async () => {
  const dir = makeTempProject();
  const { exit, stdout, stderr } = await runChild(dir);

  assert.notStrictEqual(exit, 0, `expected non-zero exit, got ${exit}`);
  assert.strictEqual(exit, 1, `expected exit 1, got ${exit}`);
  // (c) stdout purity: the child must never write a single byte to stdout.
  assert.strictEqual(stdout, '', `stdout must be empty, got: ${JSON.stringify(stdout)}`);
  // Degradation is visible on stderr only.
  assert.match(stderr, /\[sync-child\] sync failed/, `stderr should carry the failure: ${stderr}`);
  // (a) lock file REMOVED — releaseSyncLock runs in finally even when init/sync throw.
  assert.strictEqual(fs.existsSync(lockPathFor(dir)), false,
    'lock file must be removed after the child exits (release on error)');
});

test('child: lock held by a live pid → exit 0, no sync, other lock untouched, stdout empty', async () => {
  const dir = makeTempProject();
  const lockPath = lockPathFor(dir);
  // Pre-existing lock held by THIS (live) test process — isSyncLockHeld must see it.
  fs.writeFileSync(lockPath, String(process.pid), 'utf8');

  const { exit, stdout, stderr } = await runChild(dir);

  assert.strictEqual(exit, 0, `contention must be a clean exit 0, got ${exit}`);
  // (c) stdout purity again.
  assert.strictEqual(stdout, '', `stdout must be empty, got: ${JSON.stringify(stdout)}`);
  // Child skipped without syncing and announced the skip on stderr.
  assert.match(stderr, /skipping/, `stderr should announce the skip: ${stderr}`);
  assert.doesNotMatch(stderr, /sync failed/, 'contended child must not report a sync failure');
  // The child did NOT touch someone else's lock: still ours, still our pid.
  assert.strictEqual(fs.readFileSync(lockPath, 'utf8').trim(), String(process.pid),
    'the pre-existing lock must remain untouched');
});

test('child: missing --project does not corrupt the guard path (falls back to cwd)', async () => {
  // resolveProjectRoot falls back to cwd — spawning from a temp project without
  // --project must still honor the same lock/stdout contract (smoke-level check
  // that the entry is argv-tolerant, not just argv-dependent).
  const dir = makeTempProject();
  fs.writeFileSync(lockPathFor(dir), String(process.pid), 'utf8');

  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, [CHILD], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, QDRANT_URL: UNREACHABLE_URL, COLLECTION_NAME: 'gsd_test_s01_contract' },
  });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('child timed out')); }, 60000);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve(code ?? signal ?? null); });
  });

  assert.strictEqual(result, 0, `contention via cwd fallback must exit 0, got ${result}`);
  assert.strictEqual(stdout, '', 'stdout must be empty');
  assert.strictEqual(fs.readFileSync(lockPathFor(dir), 'utf8').trim(), String(process.pid),
    'lock untouched on the cwd-fallback path too');
});