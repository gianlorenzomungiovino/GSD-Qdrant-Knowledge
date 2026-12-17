'use strict';
// Contract: GSD-derivative directories (name contains '.gsd' but is not exactly
// '.gsd') are pruned from the generic walks; the canonical '.gsd' is handled
// separately by walkGsd()'s whitelist. Pattern-based, no hardcoding per variant.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { GSDKnowledgeSync, isGsdVariantDir } = require('../src/gsd-qdrant-template.js');

test('isGsdVariantDir: only the exact ".gsd" passes; any other name containing ".gsd" is a variant', () => {
  assert.strictEqual(isGsdVariantDir('.gsd'), false);          // canonical — not a variant
  assert.strictEqual(isGsdVariantDir('.gsd-backups'), true);   // backup artifact
  assert.strictEqual(isGsdVariantDir('.gsd-archives'), true);  // future variant
  assert.strictEqual(isGsdVariantDir('.gsd2'), true);          // variant with suffix chars
  assert.strictEqual(isGsdVariantDir('foo.gsd'), true);        // .gsd embedded mid-name
  assert.strictEqual(isGsdVariantDir('gsd'), false);           // no dot → not the pattern
  assert.strictEqual(isGsdVariantDir('node_modules'), false);
  assert.strictEqual(isGsdVariantDir('docs'), false);
});

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-variant-'));
  fs.mkdirSync(path.join(dir, '.gsd-backups', 'diag'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gsd-backups', 'diag', 'snap.md'), '# backup snapshot content here');
  fs.writeFileSync(path.join(dir, '.gsd-backups', 'diag', 'snap.js'), '// backup snapshot code');
  fs.writeFileSync(path.join(dir, '.gsd', 'CONTEXT.md'), '# gsd context content here');
  fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '# real guide documentation content');
  fs.writeFileSync(path.join(dir, 'README.md'), '# readme content');
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'module.exports = {};');
  return dir;
}

test('walkProjectDocs prunes .gsd-variant dirs and the canonical .gsd; keeps real docs', async () => {
  const dir = makeFixture();
  const walker = Object.create(GSDKnowledgeSync.prototype); // walks touch no instance state
  const files = await walker.walkProjectDocs(dir);
  const rel = files.map((f) => path.relative(dir, f).replace(/\\/g, '/'));
  assert.ok(rel.includes('README.md'), 'real doc kept');
  assert.ok(rel.includes('docs/guide.md'), 'nested real doc kept');
  assert.ok(!rel.some((r) => r.startsWith('.gsd-backups/')), '.gsd-backups must be pruned by the variant pattern');
  assert.ok(!rel.some((r) => r.startsWith('.gsd/')), 'canonical .gsd pruned from the generic walk (walkGsd indexes it via whitelist)');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('walkProjectCode prunes .gsd-variant dirs; keeps real code', async () => {
  const dir = makeFixture();
  const walker = Object.create(GSDKnowledgeSync.prototype);
  const files = await walker.walkProjectCode(dir);
  const rel = files.map((f) => path.relative(dir, f).replace(/\\/g, '/'));
  assert.ok(rel.includes('src/app.js'), 'real code kept');
  assert.ok(!rel.some((r) => r.startsWith('.gsd-backups/')), '.gsd-backups code must be pruned by the variant pattern');
  fs.rmSync(dir, { recursive: true, force: true });
});