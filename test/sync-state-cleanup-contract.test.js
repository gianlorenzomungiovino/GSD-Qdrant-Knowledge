#!/usr/bin/env node
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { GSDKnowledgeSync } = require('../src/gsd-qdrant-template');

function makeFake({ dir }) {
  const fake = Object.create(GSDKnowledgeSync.prototype);
  fake._syncStatePath = () => path.join(dir, '.qdrant-sync-state.json');
  fake._syncLockPath = () => path.join(dir, '.qdrant-sync.lock');
  return fake;
}

test('cleanupSyncRuntime removes sync-state and stale lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-state-cleanup-'));
  const fake = makeFake({ dir });
  fs.writeFileSync(path.join(dir, '.qdrant-sync-state.json'), JSON.stringify({ lastSync: null, indexed: {} }), 'utf8');
  fs.writeFileSync(path.join(dir, '.qdrant-sync.lock'), '999999999', 'utf8'); // dead pid

  const res = await fake.cleanupSyncRuntime();
  assert.strictEqual(res.warning, null);
  assert.strictEqual(fs.existsSync(path.join(dir, '.qdrant-sync-state.json')), false);
  assert.strictEqual(fs.existsSync(path.join(dir, '.qdrant-sync.lock')), false);
});

test('cleanupSyncRuntime leaves files intact when a LIVE sync lock is held', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-state-cleanup-live-'));
  const fake = makeFake({ dir });
  fs.writeFileSync(path.join(dir, '.qdrant-sync-state.json'), JSON.stringify({ lastSync: null, indexed: {} }), 'utf8');
  fs.writeFileSync(path.join(dir, '.qdrant-sync.lock'), String(process.pid), 'utf8'); // live pid

  const res = await fake.cleanupSyncRuntime();
  assert.strictEqual(res.warning, 'sync in flight (live lock held)');
  assert.strictEqual(fs.existsSync(path.join(dir, '.qdrant-sync-state.json')), true);
  assert.strictEqual(fs.existsSync(path.join(dir, '.qdrant-sync.lock')), true);
});

test('cleanupSyncRuntime is idempotent when files are already gone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-state-cleanup-idemp-'));
  const fake = makeFake({ dir });
  const res = await fake.cleanupSyncRuntime();
  assert.strictEqual(res.warning, null);
  assert.deepStrictEqual(res.removed, []);
});
