'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs/promises');
const os = require('node:os');
const { join } = require('node:path');
const { GSDKnowledgeSync, isExcludedFileName } = require('../src/gsd-qdrant-template.js');

// Offline contract for the name-pattern / lockfile exclusion predicate.
test('isExcludedFileName: minified bundles and source maps excluded', () => {
  assert.strictEqual(isExcludedFileName('app.min.js'), true);
  assert.strictEqual(isExcludedFileName('styles.min.css'), true);
  assert.strictEqual(isExcludedFileName('vendor.bundle.js'), true);
  assert.strictEqual(isExcludedFileName('app.js.map'), true);
  assert.strictEqual(isExcludedFileName('styles.css.map'), true);
});

test('isExcludedFileName: generated declarations and generator artifacts excluded', () => {
  assert.strictEqual(isExcludedFileName('types.d.ts'), true);
  assert.strictEqual(isExcludedFileName('client.generated.js'), true);
  assert.strictEqual(isExcludedFileName('schema.generated.ts'), true);
});

test('isExcludedFileName: all lockfiles excluded', () => {
  for (const name of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'composer.lock', 'Gemfile.lock', 'poetry.lock', 'uv.lock', 'mix.lock', 'deno.lock', 'npm-shrinkwrap.json']) {
    assert.strictEqual(isExcludedFileName(name), true, name);
  }
});

test('isExcludedFileName: package-manager debug logs and .DS_Store excluded', () => {
  assert.strictEqual(isExcludedFileName('npm-debug.log'), true);
  assert.strictEqual(isExcludedFileName('yarn-error.log'), true);
  assert.strictEqual(isExcludedFileName('.DS_Store'), true);
});

test('isExcludedFileName: real source and docs are NOT excluded', () => {
  assert.strictEqual(isExcludedFileName('App.jsx'), false);
  assert.strictEqual(isExcludedFileName('auth.js'), false);
  assert.strictEqual(isExcludedFileName('README.md'), false);
  assert.strictEqual(isExcludedFileName('package.json'), false);
  assert.strictEqual(isExcludedFileName('index.css'), false);
});

// Runtime proof that the predicate + dir pruning are applied in BOTH walks (in-memory
// fixture in os.tmpdir — never a git-tracked or gitignored path).
test('walkProjectCode/walkProjectDocs prune build dirs and drop generated/minified/lockfile noise', async () => {
  const tmp = await fs.mkdtemp(join(os.tmpdir(), 'gsd-exclusions-'));
  try {
    await fs.mkdir(join(tmp, 'build'));
    await fs.writeFile(join(tmp, 'build', 'index.js'), 'export const bundle=1;\n');
    await fs.mkdir(join(tmp, '__pycache__'));
    await fs.writeFile(join(tmp, '__pycache__', 'module.py'), 'x = 1\n');
    await fs.mkdir(join(tmp, 'docs'));
    // Noise files the code whitelist (.js/.css/.ts) would otherwise let through.
    await fs.writeFile(join(tmp, 'app.min.js'), 'var a=1;\n');
    await fs.writeFile(join(tmp, 'styles.min.css'), 'body{}\n');
    await fs.writeFile(join(tmp, 'vendor.bundle.js'), 'var v=1;\n');
    await fs.writeFile(join(tmp, 'app.js.map'), '{}\n');
    await fs.writeFile(join(tmp, 'types.d.ts'), 'export declare const x: number;\n');
    await fs.writeFile(join(tmp, 'client.generated.js'), 'var c=1;\n');
    await fs.writeFile(join(tmp, 'package-lock.json'), '{}\n');
    await fs.writeFile(join(tmp, 'npm-debug.log'), 'log\n');
    await fs.writeFile(join(tmp, '.DS_Store'), 'junk\n');
    // Real source + docs that must survive.
    await fs.writeFile(join(tmp, 'auth.js'), 'export const auth=1;\n');
    await fs.writeFile(join(tmp, 'App.jsx'), 'export default 1;\n');
    await fs.writeFile(join(tmp, 'package.json'), '{"name":"fixture"}\n');
    await fs.writeFile(join(tmp, 'README.md'), '# Fixture\n');
    await fs.writeFile(join(tmp, 'docs', 'guide.md'), '# Guide\n');
    await fs.writeFile(join(tmp, 'docs', 'notes.generated.md'), '# Generated notes\n');

    const sync = new GSDKnowledgeSync({});
    const code = await sync.walkProjectCode(tmp);
    const docFiles = await sync.walkProjectDocs(tmp);

    const rel = (p) => p.slice(tmp.length + 1).replace(/\\/g, '/');
    assert.ok(code.some((p) => rel(p) === 'auth.js'), 'auth.js must be indexed');
    assert.ok(code.some((p) => rel(p) === 'App.jsx'), 'App.jsx must be indexed');
    assert.ok(code.some((p) => rel(p) === 'package.json'), 'package.json must be indexed');
    for (const noise of ['build/index.js', '__pycache__/module.py', 'app.min.js', 'styles.min.css',
      'vendor.bundle.js', 'app.js.map', 'types.d.ts', 'client.generated.js', 'package-lock.json',
      'npm-debug.log', '.DS_Store']) {
      assert.ok(!code.some((p) => rel(p) === noise), `${noise} must not be indexed`);
    }

    assert.ok(docFiles.some((p) => rel(p) === 'README.md'), 'README.md must be indexed');
    assert.ok(docFiles.some((p) => rel(p) === 'docs/guide.md'), 'docs/guide.md must be indexed');
    assert.ok(!docFiles.some((p) => rel(p) === 'docs/notes.generated.md'), '*.generated.md must not be indexed');
    assert.ok(!docFiles.some((p) => rel(p) === 'build/index.js'), 'build dir pruned in docs walk');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
