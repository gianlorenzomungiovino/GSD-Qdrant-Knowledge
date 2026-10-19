'use strict';

/*
 * M001-S02 fixture contract proof for src/chunk-splitter.js — boundary-true
 * splitting over a polyglot corpus (R002, R006).
 *
 * Why this exists: R002 forbids a chunk ending mid-block and R006 demands every
 * chunk record HOW it was produced (split_strategy / end_boundary). Both rules
 * are pure functions of the file text, so the proof is a deterministic fixture
 * contract: a synthetic js/py/bat/minified/oversized/docs corpus, asserted
 * chunk-by-chunk by index. Decision D007's fixture-contract pattern (the S01
 * house style in test/chunk-adjacency-contract.test.js) is followed, minus the
 * client: chunkFileContent/chunkMarkdownContent call sites and the payload
 * shape are T3's job; here the splitter is pure, so no Qdrant client is
 * involved and R009 is satisfied vacuously — the live gsd_test_* proof belongs
 * to S04 (and the ceiling/enums asserted here are what S03/S04 rely on).
 *
 * Run: node --test test/chunk-splitter-contract.test.js
 * No network, no env, no .gitignore'd paths: every fixture is an inline
 * deterministic string literal.
 */

const nodeTest = require('node:test');
const assert = require('node:assert');

const split = require('../src/chunk-splitter.js');

const STRATEGIES = new Set(['declaration', 'heading', 'newline-fallback']);
const BOUNDARIES = new Set(['declaration', 'heading', 'forced']);

// ---------------------------------------------------------------------------
// Corpus: deterministic synthetic fixtures, one per language the indexer meets.
// Every fixture is written so the expected split positions can be computed from
// the literal (line lengths are stable; no reading of gitignored files).
// ---------------------------------------------------------------------------
const JS_SRC = [
  'function outer(a) {',
  '  const inner = a + 1;',
  '  const deeper = { x: inner, y: [inner, inner] };',
  '  function helper() {',
  '    return deeper;',
  '  }',
  '  return helper();',
  '}',
  'const tail = 2;',
].join('\n') + '\n';
const JS_MAX = 170; // the 159-char function block fits, the whole 175-char file does not

const PY_SRC = [
  'def top_level(a):',
  '    inner = a + 1',
  '    def nested_func():',
  '        return inner',
  '    return nested_func',
  'CONSTANT = 7',
  'def second_one():',
  '    return CONSTANT',
].join('\n') + '\n';
const PY_MAX = 110; // the whole top-level def (incl. the nested def) fits, the file does not

const BAT_SRC = [
  '@echo off',
  'set base=%1',
  ':loop',
  'set /a i+=1',
  'if %i% lss 3 goto loop',
  ':finish',
  'echo done',
  'exit /b 0',
].join('\n') + '\n';
const BAT_MAX = 50;

const MIN_SRC = 'var a=1;var b=2;var c=3;function m(x){var t=x+1;var u=t*2;return u+t;}var d=4;var e=5;var f=m(d)+e;var g=f*2;var h=g+1;var i=h*3;var j=i+2;var k=j*4;var l=k+3;var n=l*5;var p=n+4;var q=p*6;var r=q+5;var s=r*7;var t=s+6;var u=t*8;var v=u+7;var w=v*9;var x=w+8;var y=x*10;var z=y+9;';
const MIN_MAX = 60;

const BIG_SRC = [
  'const alpha = 1;',
  'function oversized(input) {',
  '  const stepOne = input + 1;',
  '  const stepTwo = stepOne * 2;',
  '  const stepThree = stepTwo - 3;',
  '  const stepFour = stepThree / 4;',
  '  return stepFour;',
  '}',
  'const beta = 2;',
  'function tiny() {',
  '  return beta;',
  '}',
].join('\n') + '\n';
const BIG_MAX = 130; // smaller than the oversized function block → forced internal split

const DOC_SRC = [
  '# Big Tool Guide',
  'Intro paragraph about the tool.',
  '## Install',
  'npm install thing here.',
  '## Usage',
  'Run the cli with flags.',
  'More flags docs.',
  '### Advanced',
  'Deep flag docs here.',
].join('\n') + '\n';
const DOC_MAX = 100;

const DOC_BIG = [
  '# Only Heading',
  'alpha sentence number one that is quite long indeed and padded out here for sure',
  'beta sentence number two that is quite long indeed and padded out here for sure too!!',
  'gamma sentence number three that is quite long indeed and padded out here for sure yeah',
  'delta sentence number four that is quite long indeed and padded out here for sure yeah!',
].join('\n') + '\n';
const DOC_BIG_MAX = 90; // no heading exists inside the oversized section

const SMALL_SRC = '# Tiny\nsmall content.\n';
const SMALL_MAX = 4000;

// ---------------------------------------------------------------------------
// Shared corpus runs. Tests 7/8/10 iterate the whole corpus; single-fixture
// tests run their own fixture so each assertion is local and readable.
// ---------------------------------------------------------------------------
function runJs(overlap = 0) { return split.splitCodeContent(JS_SRC, { maxChars: JS_MAX, overlapLines: overlap, lang: 'javascript' }); }
function runPy(overlap = 0) { return split.splitCodeContent(PY_SRC, { maxChars: PY_MAX, overlapLines: overlap, lang: 'python' }); }
function runBat(overlap = 0) { return split.splitCodeContent(BAT_SRC, { maxChars: BAT_MAX, overlapLines: overlap, lang: 'bat' }); }
function runMin(overlap = 0) { return split.splitCodeContent(MIN_SRC, { maxChars: MIN_MAX, overlapLines: overlap, lang: 'javascript' }); }
function runBig(overlap) { return split.splitCodeContent(BIG_SRC, { maxChars: BIG_MAX, overlapLines: overlap, lang: 'javascript' }); }
function runDoc(overlap = 0) { return split.splitMarkdownContent(DOC_SRC, { maxChars: DOC_MAX, overlapLines: overlap }); }
function runDocBig(overlap = 0) { return split.splitMarkdownContent(DOC_BIG, { maxChars: DOC_BIG_MAX, overlapLines: overlap }); }

// [label, results, maxChars, expected strategy for a clean edge, expected strategy for a forced edge]
const CORPUS = [
  ['js-nested-const', runJs(), JS_MAX, 'declaration', 'declaration'],
  ['py-indentation', runPy(), PY_MAX, 'declaration', 'declaration'],
  ['bat-labels', runBat(), BAT_MAX, 'declaration', 'declaration'],
  ['minified-line', runMin(), MIN_MAX, 'declaration', 'declaration'],
  ['oversized-guard-3', runBig(3), BIG_MAX, 'declaration', 'declaration'],
  ['oversized-guard-0', runBig(0), BIG_MAX, 'declaration', 'declaration'],
  ['docs-headings', runDoc(), DOC_MAX, 'heading', 'newline-fallback'],
  ['docs-oversized', runDocBig(), DOC_BIG_MAX, 'heading', 'newline-fallback'],
];

/**
 * Chunk body lines: a trailing newline's empty split artifact is not a line
 * (mirrors takeTailLines so guard arithmetic and overlap checks agree).
 */
function bodyLines(chunk) {
  const arr = chunk.content.split('\n');
  if (chunk.content.endsWith('\n')) arr.pop();
  return arr;
}

/**
 * Lines a chunk repeats from its predecessor — the surgical guard's footprint.
 * Zero for a clean edge, min(overlapLines, 3) for a forced one.
 */
function repeatedLines(prev, next) {
  const seen = new Set(bodyLines(prev));
  return bodyLines(next).filter((line) => seen.has(line)).length;
}

// ===========================================================================
// Fixture 1 — js with a nested const at brace-depth>0 (R002 core case).
// ===========================================================================
nodeTest.test('js-nested-const: split ends exactly at the closing top-level brace, labelled declaration', (t) => {
  const results = runJs();
  assert.strictEqual(results.length, 2, 'function block + tail line');

  const [fn, tail] = results;
  assert.strictEqual(fn.startLine, 1);
  assert.strictEqual(fn.endLine, 8, 'chunk ends on the line of the closing top-level brace');
  assert.deepStrictEqual([fn.splitStrategy, fn.endBoundary], ['declaration', 'declaration']);
  assert.strictEqual(fn.fullContent, false);

  const fnLines = bodyLines(fn);
  assert.strictEqual(fnLines[0], 'function outer(a) {');
  assert.strictEqual(fnLines[fnLines.length - 1], '}', 'the boundary chunk ends at the closing brace');
  assert.strictEqual(fnLines.length, 8, 'the whole function block travels in ONE chunk');
  assert.ok(fnLines.includes('  const inner = a + 1;'), 'nested const at brace-depth>0 never becomes a split point');
  assert.ok(fnLines.includes('  const deeper = { x: inner, y: [inner, inner] };'), 'object/array literals do not open a false boundary');
  assert.ok(fnLines.includes('  function helper() {') && fnLines.includes('    return deeper;'), 'nested function stays inside its parent block');

  assert.strictEqual(tail.startLine, 9);
  assert.strictEqual(tail.endLine, 10, 'EOF is the final endLine (the trailing-newline artifact line)');
  assert.strictEqual(tail.content, 'const tail = 2;\n', 'tail = exactly the remaining top-level declaration');
  assert.deepStrictEqual([tail.splitStrategy, tail.endBoundary], ['declaration', 'declaration']);

  // ceiling: a boundary split never exceeds the maxChars ceiling
  assert.ok(results.every((c) => c.content.length <= JS_MAX));
  assert.ok(results.every((c) => c.content.endsWith('\n')), 'a declaration cut always lands on a line end');
});

// ===========================================================================
// Fixture 2 — python: indentation/dedent is the boundary, an indented nested def
// is NOT.
// ===========================================================================
nodeTest.test('py-indentation: boundaries are top-level dedent edges, nested def never splits', (t) => {
  const results = runPy();
  assert.strictEqual(results.length, 2);
  const [head, second] = results;

  assert.strictEqual(head.startLine, 1);
  assert.strictEqual(head.endLine, 5, 'ends on the last line of the top-level def, at the dedent edge');
  assert.deepStrictEqual([head.splitStrategy, head.endBoundary], ['declaration', 'declaration']);
  const headLines = bodyLines(head);
  assert.strictEqual(headLines[0], 'def top_level(a):');
  assert.strictEqual(headLines[headLines.length - 1], '    return nested_func');
  assert.ok(headLines.includes('    def nested_func():'), 'nested (indented) def travels inside its parent');
  assert.ok(headLines.includes('        return inner'), 'the nested body stays attached to its header');

  assert.strictEqual(second.startLine, 6);
  assert.deepStrictEqual(bodyLines(second).slice(0, 2), ['CONSTANT = 7', 'def second_one():'], 'dedent edge starts the next chunk exactly at the top-level line');
  assert.strictEqual(second.endLine, 9, 'EOF endLine includes the trailing-newline artifact');
  assert.deepStrictEqual([second.splitStrategy, second.endBoundary], ['declaration', 'declaration']);

  assert.ok(results.every((c) => c.content.length <= PY_MAX));
  assert.ok(results.every((c) => c.content.endsWith('\n')));
});

// ===========================================================================
// Fixture 3 — Windows .bat: :labels (and goto/exit edges) are boundaries.
// ===========================================================================
nodeTest.test('bat-labels: chunk boundaries land on :label lines', (t) => {
  const results = runBat();
  assert.strictEqual(results.length, 3, 'prologue + :loop body + :finish block');

  const prologue = bodyLines(results[0]);
  assert.deepStrictEqual(prologue, ['@echo off', 'set base=%1']);
  assert.deepStrictEqual([results[0].splitStrategy, results[0].endBoundary], ['declaration', 'declaration']);

  assert.strictEqual(results[1].startLine, 3);
  assert.strictEqual(results[1].endLine, 5);
  const loopBody = bodyLines(results[1]);
  assert.strictEqual(loopBody[0], ':loop', 'chunk starts at the label');
  assert.strictEqual(loopBody[loopBody.length - 1], 'if %i% lss 3 goto loop', 'the goto line stays with its label body');
  assert.ok(!loopBody.includes(':finish'));

  assert.strictEqual(results[2].startLine, 6);
  assert.strictEqual(results[2].endLine, 9, 'EOF endLine includes the trailing-newline artifact');
  const finish = bodyLines(results[2]);
  assert.strictEqual(finish[0], ':finish');
  assert.strictEqual(finish[finish.length - 1], 'exit /b 0');
  assert.ok(results.every((c) => c.content.length <= BAT_MAX));
  assert.ok(results.every((c) => c.content.endsWith('\n')));
});

// ===========================================================================
// Fixture 4 — a single minified line: mid-line splits are permitted ONLY inside
// forced chunks.
// ===========================================================================
nodeTest.test('minified-line: internal splits are forced; mid-line cut permitted only there', (t) => {
  const results = runMin();
  assert.strictEqual(results.length, 5, 'ceil(maxChars) packing of one 280-char line');

  for (let i = 0; i < results.length; i += 1) {
    const chunk = results[i];
    assert.strictEqual(chunk.startLine, 1, 'one physical line only: every chunk is on line 1');
    assert.strictEqual(chunk.endLine, 1);
    assert.strictEqual(chunk.content.includes('\n'), false, 'a mid-line fragment contains no newline at all');
    assert.ok(chunk.content.length <= MIN_MAX);
    if (i < results.length - 1) {
      assert.strictEqual(chunk.endBoundary, 'forced', 'every non-final cut on a single-line file is forced');
      assert.strictEqual(chunk.splitStrategy, 'declaration', 'code fallback keeps the code strategy');
      assert.strictEqual(chunk.content.length, MIN_MAX, 'a mid-line forced cut fills the ceiling exactly');
    }
  }
  // the final chunk is the remainder to EOF, which is a clean end (no successor to guard)
  const last = results[results.length - 1];
  assert.strictEqual(last.endBoundary, 'declaration');
  assert.strictEqual(results.map((c) => c.content).join(''), MIN_SRC, 'splits must reassemble the file byte-for-byte');
  assert.strictEqual(last.content, MIN_SRC.slice(MIN_MAX * (results.length - 1)), 'final chunk = exact remainder');
});

// ===========================================================================
// Fixture 5 — oversized block: forced internal split + the surgical guard
// carrying min(overlapLines, 3) lines at a forced edge only.
// ===========================================================================
nodeTest.test('oversized-block: forced split carries exactly min(overlapLines,3) guard lines, and zero when overlapLines=0', (t) => {
  const withGuard = runBig(3);
  const noGuard = runBig(0);

  assert.strictEqual(withGuard.length, 4, 'the guard shrinks the budget so packing splits one time more');
  assert.strictEqual(noGuard.length, 3);

  const cut = withGuard[1];
  assert.strictEqual(cut.startLine, 2);
  assert.strictEqual(cut.endLine, 5, 'cut lands mid-function: no declaration boundary fits the ceiling');
  assert.strictEqual(cut.endBoundary, 'forced', 'mid-block cut is marked forced');
  assert.strictEqual(cut.splitStrategy, 'declaration');
  const cutLines = bodyLines(cut);
  assert.strictEqual(cutLines[0], 'function oversized(input) {');
  assert.strictEqual(cutLines[cutLines.length - 1], '  const stepThree = stepTwo - 3;');

  // guard: the NEXT chunk repeats exactly the last min(3,3) lines and shifts startLine back by 3
  const next = withGuard[2];
  const carried = cutLines.slice(-3);
  assert.deepStrictEqual(bodyLines(next).slice(0, 3), carried, 'guard = last min(overlapLines,3) lines byte-equal');
  assert.strictEqual(repeatedLines(cut, next), 3, 'guard footprint is exactly 3 repeated lines');
  assert.strictEqual(next.startLine, noGuard[2].startLine - 3, 'startLine shifted up by the guard line count');
  assert.deepStrictEqual([next.splitStrategy, next.endBoundary], ['declaration', 'forced'], 'guard-carrying chunk is itself a forced internal region');

  // overlapLines = 0 (R004 default): zero carried lines, no startLine shift
  const cleanNext = noGuard[2];
  assert.strictEqual(repeatedLines(noGuard[1], cleanNext), 0, 'overlapLines=0 carries nothing');
  assert.strictEqual(cleanNext.startLine, noGuard[1].endLine + 1, 'no guard: next chunk starts strictly after the cut');
  assert.deepStrictEqual(bodyLines(cleanNext)[0], '  const stepFour = stepThree / 4;');

  for (const run of [withGuard, noGuard]) {
    assert.ok(run.every((c) => c.content.length <= BIG_MAX), 'guard reservation keeps the ceiling intact');
  }
});

// ===========================================================================
// Fixture 6 — docs: real headings give heading/heading; a >maxChars heading-less
// section falls back to newline cuts marked forced.
// ===========================================================================
nodeTest.test('docs: headings split as heading/heading, heading-less oversized section falls back to forced', (t) => {
  const doc = runDoc();
  assert.strictEqual(doc.length, 2, 'guide head+install, then the Usage section');
  const [first, usage] = doc;
  assert.deepStrictEqual([first.splitStrategy, first.endBoundary], ['heading', 'heading']);
  assert.strictEqual(first.startLine, 1);
  assert.strictEqual(first.endLine, 4, 'ends right before the next ATX heading');
  assert.strictEqual(bodyLines(first)[0], '# Big Tool Guide');
  assert.strictEqual(bodyLines(first)[bodyLines(first).length - 1], 'npm install thing here.');
  assert.deepStrictEqual([usage.splitStrategy, usage.endBoundary], ['heading', 'heading']);
  assert.strictEqual(usage.startLine, 5);
  assert.strictEqual(bodyLines(usage)[0], '## Usage', 'chunk starts exactly at the heading line');
  assert.strictEqual(usage.endLine, 10, 'EOF endLine includes the trailing-newline artifact');
  assert.ok(doc.every((c) => c.content.length <= DOC_MAX && c.content.endsWith('\n')));

  const big = runDocBig();
  assert.strictEqual(big.length, 5);
  for (let i = 0; i < big.length - 1; i += 1) {
    const chunk = big[i];
    assert.strictEqual(chunk.endBoundary, 'forced', 'no heading in range → forced newline cut');
    assert.strictEqual(chunk.splitStrategy, 'newline-fallback', 'strategy records the fallback, not a heading split');
    assert.ok(chunk.content.endsWith('\n'), 'a doc fallback cut still lands on a line end');
    assert.ok(chunk.content.length <= DOC_BIG_MAX);
    if (i >= 1) assert.ok(!bodyLines(chunk).some((line) => /^#{1,6}\s+/.test(line)), 'the oversized section really has no heading');
  }
  assert.strictEqual(big[0].endLine, 1, 'the heading is isolated: the first paragraph does not fit beside it');
  assert.strictEqual(big[big.length - 1].endBoundary, 'heading', 'EOF is a clean end; only mid-file cuts are forced');
  assert.strictEqual(big.map((c) => c.content).join(''), DOC_BIG, 'doc splits reassemble the file');
});

// ===========================================================================
// Fixture 7 — the maxChars CEILING property across the whole corpus, plus the
// label enum (R006: every non-full chunk carries a legal strategy + boundary).
// ===========================================================================
nodeTest.test('ceiling-and-enum: no chunk exceeds --chunk-max anywhere, labels stay in the enum', (t) => {
  for (const [label, results, maxChars, cleanLabel, forcedStrategy] of CORPUS) {
    assert.ok(results.length >= 1, `${label}: produced something`);
    for (const chunk of results) {
      assert.ok(chunk.content.length <= maxChars, `${label}: ceiling honoured (${chunk.content.length} <= ${maxChars})`);
      assert.ok(Number.isInteger(chunk.startLine) && Number.isInteger(chunk.endLine), `${label}: line coords integral`);
      assert.ok(chunk.startLine >= 1 && chunk.endLine >= chunk.startLine, `${label}: line coords sane`);
      if (chunk.fullContent) {
        assert.strictEqual(chunk.splitStrategy, null, `${label}: only a fullContent chunk is null-labelled`);
        assert.strictEqual(chunk.endBoundary, null);
      } else {
        assert.ok(STRATEGIES.has(chunk.splitStrategy), `${label}: split_strategy in enum`);
        assert.ok(BOUNDARIES.has(chunk.endBoundary), `${label}: end_boundary in enum`);
        // the label is the truth: a clean edge carries the language's clean label,
        // a forced edge carries the language's fallback strategy.
        if (chunk.endBoundary === 'forced') {
          assert.strictEqual(chunk.splitStrategy, forcedStrategy, `${label}: forced edge records the fallback strategy`);
        } else {
          assert.strictEqual(chunk.endBoundary, cleanLabel, `${label}: clean edge labelled with the language boundary type`);
          assert.strictEqual(chunk.splitStrategy, cleanLabel);
        }
      }
    }
  }
});

// ===========================================================================
// Fixture 8 — clean-boundary fixtures repeat NOTHING (no gratuitous overlap).
// ===========================================================================
nodeTest.test('clean-boundaries: zero overlap — nothing is repeated, line numbers stay contiguous', (t) => {
  const cleanRuns = [
    ['js-nested-const', runJs()],
    ['py-indentation', runPy()],
    ['bat-labels', runBat()],
    ['docs-headings', runDoc()],
  ];
  for (const [label, results] of cleanRuns) {
    for (let i = 1; i < results.length; i += 1) {
      const prev = results[i - 1];
      const next = results[i];
      assert.notStrictEqual(prev.endBoundary, 'forced', `${label}: corpus of clean fixtures has no forced edge`);
      assert.strictEqual(repeatedLines(prev, next), 0, `${label}: clean edge repeats zero lines`);
      assert.strictEqual(next.startLine, prev.endLine + 1, `${label}: no overlap → contiguous line numbering`);
    }
  }
});

// ===========================================================================
// Fixture 9 — small file: the single fullContent chunk is the null case.
// ===========================================================================
nodeTest.test('small-file: single fullContent chunk, null strategy/null boundary', (t) => {
  const md = split.splitMarkdownContent(SMALL_SRC, { maxChars: SMALL_MAX });
  assert.strictEqual(md.length, 1);
  assert.strictEqual(md[0].fullContent, true);
  assert.strictEqual(md[0].content, SMALL_SRC, 'content passes through untouched');
  assert.strictEqual(md[0].startLine, 1);
  assert.strictEqual(md[0].endLine, SMALL_SRC.split('\n').length);
  assert.strictEqual(md[0].splitStrategy, null, 'no split decision was made → null');
  assert.strictEqual(md[0].endBoundary, null);

  const code = split.splitCodeContent('const one = 1;\n', { maxChars: SMALL_MAX, overlapLines: 3, lang: 'javascript' });
  assert.strictEqual(code.length, 1);
  assert.strictEqual(code[0].fullContent, true);
  assert.deepStrictEqual([code[0].splitStrategy, code[0].endBoundary], [null, null],
    'overlapLines is irrelevant when nothing splits');
});

// ===========================================================================
// Fixture 10 — the guard exists ONLY at forced edges: any chunk whose
// predecessor ended on a clean boundary duplicates nothing.
// ===========================================================================
nodeTest.test('forced-edge-only-guard: a clean predecessor never donates carried lines', (t) => {
  for (const [label, results, maxChars] of CORPUS) {
    for (let i = 1; i < results.length; i += 1) {
      const prev = results[i - 1];
      const next = results[i];
      if (prev.endBoundary !== 'forced') {
        assert.strictEqual(repeatedLines(prev, next), 0, `${label}: clean predecessor → zero carried lines`);
        assert.strictEqual(next.startLine, prev.endLine + 1, `${label}: clean predecessor → unshifted startLine`);
      }
    }
    // forced edges carry at most min(3, overlapLines) lines and never break the ceiling
    const guardCap = label === 'oversized-guard-3' ? 3 : 0;
    for (let i = 1; i < results.length; i += 1) {
      if (results[i - 1].endBoundary === 'forced') {
        assert.ok(repeatedLines(results[i - 1], results[i]) <= guardCap,
          `${label}: a forced edge carries no more than the configured guard`);
      }
    }
  }
});
