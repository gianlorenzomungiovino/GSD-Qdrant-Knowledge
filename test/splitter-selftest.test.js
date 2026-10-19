'use strict';

/*
 * M001-S02 T1 self-test for src/chunk-splitter.js — obviously-correct js cases.
 *
 * Why this exists: T1 (the pure splitter module) needs its own executable
 * verification before the polyglot fixture contract lands in
 * test/chunk-splitter-contract.test.js (S02-T2). These three cases pin the
 * core invariants: a function whose body carries a nested const is NEVER cut
 * inside when a true boundary fits; a forced cut carries EXACTLY the last
 * min(overlapLines, 3) lines into the next chunk; a small file stays a single
 * null-labelled fullContent chunk.
 *
 * Run: node --test test/splitter-selftest.test.js
 * R009: the splitter is pure — no network, no Qdrant involvement here.
 */

const nodeTest = require('node:test');
const assert = require('node:assert');

const splitCodeContent = require('../src/chunk-splitter.js').splitCodeContent;

// A js source with a nested const at brace-depth > 1 inside outer(). Byte-exact
// line layout matters: the assertions below count lines, so the fixture is a
// deterministic join, not a template literal.
const JS_NESTED = [
  'function outer() {',
  '  const inner = {',
  '    a: 1,',
  '    b: 2,',
  '  };',
  '  return inner;',
  '}',
  'function second() {',
  '  return 2;',
  '}',
].join('\n');

// ---------------------------------------------------------------------------
// Case 1 — boundary-true split: with maxChars=90 the closing '}' of outer()
// (line 7, 1-based) FITS, so the split MUST happen there and never inside the
// function body. Zero overlap on clean edges.
// ---------------------------------------------------------------------------
nodeTest.test('js nested const: boundary at top-level closing brace, never inside', () => {
  const chunks = splitCodeContent(JS_NESTED, { maxChars: 90 });

  assert.strictEqual(chunks.length, 2, 'expected a split into outer() + second()');
  const [c0, c1] = chunks;

  // The first chunk ends EXACTLY at the top-level closing brace line.
  assert.strictEqual(c0.endLine, 7, 'chunk must end at the closing top-level brace line');
  assert.strictEqual(c0.content.trimEnd().split('\n').pop(), '}', 'must end on the } line');
  assert(c0.content.includes('  const inner = {'), 'nested const stays inside the chunk');
  assert(c0.content.includes('  };'), 'nested block close stays inside the chunk');

  // Label contract (D012 enums).
  assert.strictEqual(c0.splitStrategy, 'declaration');
  assert.strictEqual(c0.endBoundary, 'declaration');
  assert.strictEqual(c1.splitStrategy, 'declaration');
  assert.strictEqual(c1.endBoundary, 'declaration');
  assert.strictEqual(c0.startLine, 1);
  assert.strictEqual(c1.startLine, 8);

  // Zero overlap on clean-boundary successors: the next chunk must not repeat
  // the previous chunk's last line.
  const lastLineOfC0 = c0.content.trimEnd().split('\n').pop();
  assert.notStrictEqual(c1.content.split('\n')[0], lastLineOfC0, 'clean edge carries no guard');

  // Ceiling property across this fixture.
  for (const c of chunks) {
    assert(c.content.length <= 90, 'chunk exceeds maxChars ceiling');
  }
});

// ---------------------------------------------------------------------------
// Case 2 — forced cut + surgical guard: with maxChars=60 no true boundary fits
// inside outer(), so the first cut MUST be forced (newline inside the function).
// With overlapLines=5 the next chunk MUST carry exactly the last min(5,3)=3
// lines and its startLine MUST be adjusted accordingly.
// ---------------------------------------------------------------------------
nodeTest.test('forced cut carries exactly min(overlapLines,3) guard lines', () => {
  const chunks = splitCodeContent(JS_NESTED, { maxChars: 60, overlapLines: 5 });

  const [c0, c1] = chunks;
  assert.strictEqual(c0.endBoundary, 'forced', 'no true boundary fits → forced edge');

  // Guard: exactly the last 3 lines (min(5, MAX_GUARD_LINES=3)) of chunk 0.
  const c0Lines = c0.content.replace(/\n$/, '').split('\n');
  const expectedGuard = c0Lines.slice(-3);
  assert.strictEqual(expectedGuard.length, 3);
  const c1Lines = c1.content.split('\n');
  assert.deepStrictEqual(c1Lines.slice(0, 3), expectedGuard, 'next chunk carries exactly the guard lines');

  // startLine adjustment: first real line is c0.endLine + 1, pulled back by 3.
  assert.strictEqual(c1.startLine, c0.endLine + 1 - 3);

  // Ceiling still holds WITH the carried guard lines.
  for (const c of chunks) assert(c.content.length <= 60, 'guard must not break the ceiling');
});

// ---------------------------------------------------------------------------
// Case 3 — the null case: a file at or under the ceiling is ONE fullContent
// chunk with splitStrategy/endBoundary null.
// ---------------------------------------------------------------------------
nodeTest.test('small file → single fullContent chunk with null labels', () => {
  const tiny = ['const a = 1;', 'const b = 2;', ''].join('\n');
  const chunks = splitCodeContent(tiny, { maxChars: 100 });

  assert.strictEqual(chunks.length, 1);
  const [only] = chunks;
  assert.strictEqual(only.fullContent, true);
  assert.strictEqual(only.splitStrategy, null);
  assert.strictEqual(only.endBoundary, null);
  assert.strictEqual(only.startLine, 1);
  assert.strictEqual(only.endLine, 3);
  assert.strictEqual(only.content, tiny);
});

// Negative guard: a non-string content must bubble a clear TypeError.
nodeTest.test('non-string content throws TypeError', () => {
  const thrown = (fn) => {
    try { fn(); } catch (err) { return err; }
    throw new Error('expected a throw');
  };
  const err = thrown(() => splitCodeContent(42, { maxChars: 50 }));
  assert(err instanceof TypeError, 'must be a TypeError');
  assert(/content must be a string/.test(err.message));
});
