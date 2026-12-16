// Regression contract for the 2.4.1 stdio breakage (QDRANT-KNOWLEDGE-2.4.1-STDIO-REPORT.md).
//
// Symptom: with a folder/symlink (junction) install — `npm i -g <folder>` or
// `npm link` — the MCP entry point exited(1) BEFORE server.connect(transport),
// so stdout never produced an initialize handshake and stdio clients died with
// "MCPError: Connection closed". Two combined defects in the GSDKnowledgeSync
// load block of src/gsd-qdrant-mcp/index.js:
//   1. require.resolve('gsd-qdrant-knowledge') run from inside the package:
//      Node resolves __dirname to the realpath, which sits OUTSIDE the
//      node_modules tree for symlink installs, so the resolution walk never
//      sees the package directory -> MODULE_NOT_FOUND.
//   2. the fallback pointed at ../index.js (src/index.js), which does not exist
//      in the package layout -> process.exit(1) with an empty stdout.
//
// This test reproduces the exact install shape: a temp node_modules tree with
// `gsd-qdrant-knowledge` symlinked/junctioned to the repo root, then spawns the
// real MCP entry point through the symlink path and asserts the JSON-RPC
// initialize handshake arrives on stdout. Hermetic: no Qdrant, no network —
// the template module is lightweight at require time and the handshake does
// not touch the collection.
// Run with: node --test test/mcp-symlink-handshake-contract.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const HANDSHAKE_TIMEOUT_MS = 20000;

function makeInstallTree() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gqk-symlink-'));
  const nmDir = path.join(tmp, 'node_modules');
  fs.mkdirSync(nmDir, { recursive: true });
  const linkPath = path.join(nmDir, 'gsd-qdrant-knowledge');
  // junction (win32, no admin needed) / dir symlink (posix)
  fs.symlinkSync(REPO_ROOT, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  return { tmp, linkPath };
}

function cleanup(linkPath, tmp) {
  // unlink the junction/symlink FIRST — recursive rm on a junction could walk
  // into the real target on some platforms.
  try { fs.unlinkSync(linkPath); } catch (_) {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}

function readHandshake(child) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      reject(new Error(`No initialize response on stdout within ${HANDSHAKE_TIMEOUT_MS} ms (handshake timed out)`));
    }, HANDSHAKE_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      for (const line of buf.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        clearTimeout(timer);
        resolve(trimmed);
        return;
      }
      buf = '';
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`MCP child exited with code ${code} before answering initialize (stdout empty = the 2.4.1 regression)`));
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

test('MCP entry point completes initialize handshake from a symlinked (junction) install', async () => {
  const { tmp, linkPath } = makeInstallTree();
  const entry = path.join(linkPath, 'src', 'gsd-qdrant-mcp', 'index.js');
  // Sanity: the spawn goes through the symlink path, so __dirname (realpath)
  // is the repo root — outside the temp node_modules walk, exactly the
  // installed-via-symlink condition from the report.
  assert.ok(fs.existsSync(entry), 'entry point reachable through the symlink');

  let stderrBuf = '';
  const child = childProcess.spawn(process.execPath, [entry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  child.stderr.on('data', (c) => { stderrBuf += c.toString(); });

  try {
    const request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'symlink-handshake-contract', version: '0.0.0' },
      },
    };
    child.stdin.write(JSON.stringify(request) + '\n');

    const line = await readHandshake(child);
    const msg = JSON.parse(line);
    assert.strictEqual(msg.jsonrpc, '2.0', 'stdout line is valid JSON-RPC');
    assert.strictEqual(msg.id, 1, 'response matches the initialize request id');
    assert.ok(msg.result && msg.result.serverInfo, 'initialize result carries serverInfo');
    assert.strictEqual(msg.result.serverInfo.name, 'gsd-qdrant-knowledge');
    assert.ok(
      !stderrBuf.includes('Failed to load GSDKnowledgeSync'),
      `stderr must not report the load failure; got: ${stderrBuf.slice(0, 400)}`
    );
  } finally {
    child.kill();
    cleanup(linkPath, tmp);
  }
});

test('MCP entry point from a symlinked install survives a tools/list request', async () => {
  const { tmp, linkPath } = makeInstallTree();
  const entry = path.join(linkPath, 'src', 'gsd-qdrant-mcp', 'index.js');

  let stderrBuf = '';
  const child = childProcess.spawn(process.execPath, [entry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  child.stderr.on('data', (c) => { stderrBuf += c.toString(); });

  try {
    const init = {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {
        protocolVersion: '2024-11-05', capabilities: {},
        clientInfo: { name: 'symlink-handshake-contract', version: '0.0.0' },
      },
    };
    child.stdin.write(JSON.stringify(init) + '\n');
    await readHandshake(child);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const toolsReq = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
    child.stdin.write(JSON.stringify(toolsReq) + '\n');

    // Read responses until the tools/list reply arrives.
    const reply = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('tools/list reply timed out')), HANDSHAKE_TIMEOUT_MS);
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch (_) { continue; }
          if (msg.id === 2) { clearTimeout(timer); resolve(msg); return; }
        }
      });
      child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`child exited with ${code}`)); });
    });

    assert.strictEqual(reply.jsonrpc, '2.0');
    assert.ok(Array.isArray(reply.result && reply.result.tools), 'tools/list returns a tools array');
    assert.ok(reply.result.tools.some((t) => t.name === 'auto_retrieve'), 'auto_retrieve tool is registered');
    assert.ok(
      !stderrBuf.includes('Failed to load GSDKnowledgeSync'),
      `stderr must not report the load failure; got: ${stderrBuf.slice(0, 400)}`
    );
  } finally {
    child.kill();
    cleanup(linkPath, tmp);
  }
});