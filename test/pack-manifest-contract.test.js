'use strict';

/*
 * Pack-manifest contract guard (anti-MEM116/MEM032): every module the bundled
 * entry points require must be covered by the npm "files" whitelist in
 * package.json, otherwise an installed user hits MODULE_NOT_FOUND at runtime —
 * the exact failure mode that broke the 2.4.0 tarball (the detached sync child
 * and the serving shared-runtime were required at runtime but never whitelisted).
 *
 * Mechanism: static require-graph walk (node:fs + node:path only — no network,
 * no Qdrant, no module execution). From the bundled entry points, follow every
 * relative require (literal specifiers and path.join(__dirname, ...) forms)
 * transitively, plus a supplementary scan of 'src/...js' string literals that
 * cover cli.js's dynamic findFileInCliRoot fallbacks. Every resolved module
 * must be covered by a "files" entry (exact file or directory prefix).
 *
 * Run: node --test test/pack-manifest-contract.test.js
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const FILES = Array.isArray(pkg.files) ? pkg.files : [];

// The bundled entry points: CLI, MCP serving, the detached sync child the
// serving spawns, the sync template both of them load, the serving hot-path
// runtime required by index.js, and the query cache.
const ENTRY_POINTS = [
  'src/cli.js',
  'src/gsd-qdrant-mcp/index.js',
  'src/gsd-qdrant-sync-child.js',
  'src/gsd-qdrant-template.js',
  'src/gsd-qdrant-mcp/shared-runtime.js',
  'src/query-cache.js',
];

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function readRepo(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

/**
 * Extract relative module specifiers from a require() call argument.
 * Handles: require('./x'), require('../x/y'), require('local.js') and the
 * path.join(__dirname, '..', 'x.js') form used across the codebase.
 * Dynamic forms (variables, function-call expressions) are skipped — the
 * supplementary literal scan below covers the known fallback patterns.
 */
function extractRelativeRequires(src) {
  const out = [];
  const callRe = /require\(((?:[^()]|\([^()]*\))*)\)/g;
  let m;
  while ((m = callRe.exec(src)) !== null) {
    const arg = m[1].trim();
    if (/^['"]/.test(arg)) {
      const quote = arg[0];
      const end = arg.indexOf(quote, 1);
      if (end > 0) out.push(arg.slice(1, end));
      continue;
    }
    if (arg.startsWith('path.join(')) {
      const literals = [...arg.matchAll(/(['"])((?:\\.|(?!\1)[^\\])*)\1/g)]
        .map((x) => x[2])
        .filter((s) => s !== '__dirname');
      if (literals.length > 0) out.push(literals.join('/'));
    }
  }
  return out.filter(isRelativeSpec);
}

function isRelativeSpec(spec) {
  if (typeof spec !== 'string' || spec.length === 0) return false;
  if (spec === '__dirname') return false;
  // Relative forms ('./x', '../x') and local file specifiers ('shared-runtime.js').
  // Package specifiers ('zod', '@qdrant/js-client-rest', 'path') are excluded.
  return spec.startsWith('.') || spec.endsWith('.js');
}

/**
 * Resolve a specifier relative to the requiring file. Returns the repo-relative
 * posix path of the resolved module, or null when it does not resolve to an
 * existing file on disk (with or without the .js extension).
 */
function resolveModule(fromRel, spec) {
  const baseDir = path.dirname(fromRel);
  const candidates = [spec, `${spec}.js`];
  for (const candidate of candidates) {
    const abs = path.resolve(ROOT, baseDir, candidate);
    if (!abs.startsWith(ROOT)) continue; // escape guard: never leave the repo
    try {
      if (fs.statSync(abs).isFile()) return toPosix(path.relative(ROOT, abs));
    } catch {
      // not a file — try the next candidate
    }
  }
  return null;
}

/** Whitelist coverage: exact file entry, or a directory prefix entry ("dir/"). */
function isWhitelisted(rel) {
  return FILES.some((entry) => entry === rel || (entry.endsWith('/') && rel.startsWith(entry)));
}

nodeTest.test('every bundled entry point exists and is whitelisted in "files"', (t) => {
  for (const entry of ENTRY_POINTS) {
    assert.ok(fs.existsSync(path.join(ROOT, entry)), `entry point ${entry} must exist on disk`);
    assert.ok(isWhitelisted(entry), `"files" whitelist must include entry point ${entry}`);
  }
});

nodeTest.test('transitive require-graph of the entry points is fully whitelisted', (t) => {
  const violations = [];
  const visited = new Set();
  const queue = [...ENTRY_POINTS];

  while (queue.length > 0) {
    const rel = queue.shift();
    if (visited.has(rel)) continue;
    visited.add(rel);
    if (!isWhitelisted(rel)) violations.push(`${rel} (required module missing from "files")`);

    let src;
    try {
      src = readRepo(rel);
    } catch {
      continue; // unresolvable source — nothing to walk
    }
    for (const spec of extractRelativeRequires(src)) {
      const resolved = resolveModule(rel, spec);
      if (resolved && !visited.has(resolved)) queue.push(resolved);
    }
  }

  // Non-vacuity: the walk must actually find the module graph, not an empty set
  // (a silently broken scanner would otherwise pass by finding nothing).
  assert.ok(visited.size >= 8,
    `require-graph walk must cover the bundled module graph (found ${visited.size} modules: ${[...visited].join(', ')})`);
  assert.deepEqual(violations, [],
    `modules required at runtime but missing from the npm "files" whitelist (installed users would hit MODULE_NOT_FOUND): ${violations.join('; ')}`);
});

nodeTest.test('the detached sync child and the serving shared-runtime are explicitly whitelisted', (t) => {
  // The two modules whose omission broke the 2.4.0 tarball: the serving spawns
  // src/gsd-qdrant-sync-child.js at runtime and index.js requires
  // src/gsd-qdrant-mcp/shared-runtime.js. Both must be listed explicitly.
  assert.ok(FILES.includes('src/gsd-qdrant-sync-child.js'),
    '"files" must explicitly list src/gsd-qdrant-sync-child.js (spawned by the serving at runtime)');
  assert.ok(FILES.includes('src/gsd-qdrant-mcp/shared-runtime.js'),
    '"files" must explicitly list src/gsd-qdrant-mcp/shared-runtime.js (required by index.js)');
});

nodeTest.test('static src/*.js string literals (dynamic fallbacks) resolve inside the whitelist', (t) => {
  // Supplementary scan: cli.js loads modules through dynamic expressions like
  // require(findFileInCliRoot('re-ranking.js') || 'src/re-ranking.js'). The
  // structured walk cannot see those specifiers, so every 'src/...js' string
  // literal in the entry files must resolve to a real file AND be whitelisted.
  const violations = [];
  for (const entry of ENTRY_POINTS) {
    const src = readRepo(entry);
    const literals = [...src.matchAll(/(['"])((?:src|\.\.?\/)[\w./-]*\.js)\1/g)].map((x) => x[2]);
    for (const literal of literals) {
      const resolved = resolveModule(entry, literal);
      if (resolved === null) continue; // not a module reference (docs path etc.)
      if (!isWhitelisted(resolved)) violations.push(`${entry}: '${literal}' resolves to ${resolved} which is missing from "files"`);
    }
  }
  assert.deepEqual(violations, [],
    `dynamic-fallback module literals must be whitelisted: ${violations.join('; ')}`);
});