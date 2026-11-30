'use strict';

/*
 * dev/mcp-config-resolver.test.js — pure-core contract proof for M003/S01/S01-T1.
 *
 * Run: node --test dev/mcp-config-resolver.test.js
 *
 * Deterministic, self-contained: NO live Qdrant server, NO reading of the real
 * project .mcp.json — every input is an inline synthetic config TEXT. Proves the
 * pure parse/resolve contract: a full config resolves, and each malformed shape
 * throws an Error whose message names the exact missing item (the loud, greppable
 * failure the dev CLI relies on). S01-T2 extends the SAME file with probeActualQuantization
 * + the no-arg CLI; this file grows alongside it.
 *
 * Imports only './mcp-config-resolver.js' by relative path (sibling in dev/).
 */

const nodeTest = require('node:test');
const assert = require('node:assert');

const resolver = require('../dev/mcp-config-resolver.js');
const { parseMcpConfig } = resolver;

// ---------------------------------------------------------------------------
// Synthetic configs — inline JSON TEXT so JSON.parse failure paths are real.
// ---------------------------------------------------------------------------
const FULL_VALID = JSON.stringify({
  mcpServers: {
    'gsd-qdrant': {
      command: 'node',
      args: ['index.js'],
      env: {
        QDRANT_URL: 'http://localhost:6333',
        COLLECTION_NAME: 'gsd_memory',
        QDRANT_QUANTIZATION: 'turbo',
        QDRANT_TURBO_BITS: 'bits8',
      },
    },
  },
});

const MISSING_COLLECTION = JSON.stringify({
  mcpServers: {
    'gsd-qdrant': { env: { QDRANT_URL: 'http://localhost:6333', QDRANT_QUANTIZATION: 'turbo' } },
  },
});

const MISSING_URL = JSON.stringify({
  mcpServers: {
    'gsd-qdrant': { env: { COLLECTION_NAME: 'gsd_memory' } },
  },
});

const NO_QDRANT_BLOCK = JSON.stringify({
  mcpServers: { 'some-other-server': { env: { QDRANT_URL: 'x' } } },
});

const MALFORMED = '{"mcpServers": {"gsd-qdrant": { env: }}}'; // unquoted key + dangling

const QUANT_ABSENT = JSON.stringify({
  mcpServers: {
    'gsd-qdrant': {
      env: { QDRANT_URL: 'http://localhost:6333', COLLECTION_NAME: 'gsd_memory' },
    },
  },
});

// ---------------------------------------------------------------------------
// Small helper: assert a call throws AND the message matches a regex. assert.throws
// with a RegExp matcher also tests error .name, which is brittle here — so capture
// the error explicitly and match its .message (the greppable failure line shape).
// ---------------------------------------------------------------------------
function expectThrowMessage(fn, re) {
  let err;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err && err instanceof Error, 'expected an Error to be thrown');
  assert.match(err.message, re);
}

nodeTest.describe('parseMcpConfig: full valid config resolves');
nodeTest.test('full', () => {
  const got = parseMcpConfig(FULL_VALID);
  assert.strictEqual(got.url, 'http://localhost:6333');
  assert.strictEqual(got.collection, 'gsd_memory');
  assert.strictEqual(got.declared.mode, 'turbo');
  assert.strictEqual(got.declared.turboBits, 'bits8');
});

nodeTest.describe('parseMcpConfig: loud, named missing-key failures');
nodeTest.test('missing COLLECTION_NAME throws naming COLLECTION_NAME', () => {
  expectThrowMessage(() => parseMcpConfig(MISSING_COLLECTION), /missing required keys:.*COLLECTION_NAME/);
});

nodeTest.test('missing url throws naming QDRANT_URL', () => {
  expectThrowMessage(() => parseMcpConfig(MISSING_URL), /missing required keys:.*QDRANT_URL/);
});

nodeTest.test('missing gsd-qdrant server block throws block-absent', () => {
  expectThrowMessage(() => parseMcpConfig(NO_QDRANT_BLOCK), /mcpServers\.gsd-qdrant block absent/);
});

nodeTest.test('malformed JSON throws with parse reason', () => {
  expectThrowMessage(() => parseMcpConfig(MALFORMED), /^invalid JSON: .+/);
});

nodeTest.describe('parseMcpConfig: quantization absent defaults declared mode to none');
nodeTest.test('quantization absent -> declared.mode none, turboBits null', () => {
  const got = parseMcpConfig(QUANT_ABSENT);
  assert.strictEqual(got.url, 'http://localhost:6333');
  assert.strictEqual(got.collection, 'gsd_memory');
  assert.strictEqual(got.declared.mode, 'none');
  assert.strictEqual(got.declared.turboBits, null);
});

// ---------------------------------------------------------------------------
// resolveProjectConfig is exported as an async function (interface shape only —
// S01-T2 wires the live demo; here we do not read the real project .mcp.json).
// ---------------------------------------------------------------------------
nodeTest.describe('module exports resolveProjectConfig as a callable interface');
nodeTest.test('resolveProjectConfig is an exported function', () => {
  assert.strictEqual(typeof resolver.resolveProjectConfig, 'function');
});

// ---------------------------------------------------------------------------
// S01-T2 interface contract: probeActualQuantization is exported as a callable
// async function (no live call here — deterministic test stays server-free).
// ---------------------------------------------------------------------------
nodeTest.describe('module exports probeActualQuantization as a callable interface');
nodeTest.test('probeActualQuantization is an exported async function', () => {
  assert.strictEqual(typeof resolver.probeActualQuantization, 'function');
  // An async function's .constructor is the AsyncFunction constructor.
  assert.strictEqual(resolver.probeActualQuantization.constructor?.name, 'AsyncFunction');
});
