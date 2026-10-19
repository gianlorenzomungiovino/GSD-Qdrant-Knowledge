'use strict';

/*
 * M001-S02 delegation contract — GSDKnowledgeSync.chunkFileContent/chunkMarkdownContent
 * are thin shims delegating to src/chunk-splitter.js, and the payload builders write
 * split_strategy/end_boundary from the chunk records (R004 default 0, R006 payload
 * markers, D012 delegation).
 *
 * Why this exists: S02-T3 rewired src/gsd-qdrant-template.js. What the pure-splitter
 * proofs (test/splitter-selftest.test.js S02-T1, test/chunk-splitter-contract.test.js
 * S02-T2) cannot show: (1) the class methods return byte-identical records to direct
 * splitter calls for js-nested-const, minified-line and docs-headings fixtures; (2)
 * the enum defaults (GUARD LINES 0) landed at every call site — constructor fallback,
 * sync scope, cli.js and CONFIG-REFERENCE.txt; (3) buildChunkedCodePayload/buildChunkedDocPayload
 * emit split_strategy/end_boundary while buildChunkedCodeText/buildChunkedDocText stay
 * untouched (R004: embedding headers unchanged).
 *
 * No Qdrant client and no instantiation: the methods are read via
 * GSDKnowledgeSync.prototype — class bodies are strict-mode, so a delegate touching
 * `this` would throw here; proving the delegates are `this`-free is part of the contract.
 *
 * Run: node --test test/chunk-delegation-contract.test.js
 * No network, no env, no gitignored paths: every fixture is an inline literal.
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
const nodePath = require('node:path');
const nodeFs = require('node:fs');

const split = require('../src/chunk-splitter.js');
const templateModule = require('../src/gsd-qdrant-template.js');
const GSDK = templateModule.GSDKnowledgeSync;

const RECORD_KEYS = ['content', 'startLine', 'endLine', 'fullContent', 'splitStrategy', 'endBoundary'];

// ---------------------------------------------------------------------------
// Fixtures (small inline copies of the T2 corpus — this test must not require it).
// ---------------------------------------------------------------------------
const JS_NESTED = [
  'function outer(a) {',
  '  const inner = a + 1;',
  '  const deeper = { x: inner, y: [inner, inner] };',
  '  function helper() {',
  '    const deepConst = { never: "cut inside" };',
  '    return deepConst;',
  '  }',
  '  return helper(inner);',
  '}',
  'function second(x) {',
  '  return x;',
  '}',
  '',
].join('\n');
const JS_MAX = 220; // the closing top-level brace of outer() fits → clean declaration cut

const MIN_SRC = 'var a=1;var b=2;var c=3;function m(x){var t=x+1;var u=t*2;return u+t;}var d=4;var e=5;var f=m(d)+e;var g=f*2;var h=g+1;var i=h*3;var j=i+2;var k=j*4;var l=k+3;var n=l*5;var p=n+4;var q=p*6;var r=q+5;var s=r*7;var t=s+6;var u=t*8;var v=u*7;var w=v*9;var x=w+8;var y=x*10;var z=y+9;';
const MIN_MAX = 60;

const DOC_HEADS = [
  '# Alpha',
  'alpha body one: deterministic filler text.',
  'alpha body two: deterministic filler text.',
  '## Beta',
  'beta body one: deterministic filler text.',
  'beta body two: deterministic filler text.',
].join('\n');
const DOC_MAX = 95; // lines 0-2 fit (92 chars), the Beta heading line does not (100)

const TINY_SRC = '# Tiny\nNothing to split here.';

function keysOf(chunk) { return Object.keys(chunk); }

// ---------------------------------------------------------------------------
// 1 — Delegation byte-identity: class methods ≡ direct splitter calls.
// ---------------------------------------------------------------------------
nodeTest.test('js-nested-const: chunkFileContent returns records identical to splitCodeContent', (t) => {
  const viaTemplate = GSDK.prototype.chunkFileContent(JS_NESTED, JS_MAX, 0);
  const direct = split.splitCodeContent(JS_NESTED, { maxChars: JS_MAX, overlapLines: 0 });
  assert.ok(viaTemplate.length >= 2, 'fixture must actually split through the delegation');
  assert.deepStrictEqual(viaTemplate, direct, 'byte-identical to a direct pure-splitter call');
  for (const chunk of viaTemplate) {
    assert.deepStrictEqual(keysOf(chunk), RECORD_KEYS, 'record shape = existing fields + splitStrategy/endBoundary');
    assert.ok(chunk.content.length <= JS_MAX, 'maxChars is a ceiling');
  }
  const boundaryChunk = viaTemplate[0];
  assert.strictEqual(boundaryChunk.endBoundary, 'declaration', 'ends at a true declaration edge');
  assert.strictEqual(boundaryChunk.splitStrategy, 'declaration', 'strategy recorded on boundary chunks');
  assert.ok(boundaryChunk.content.includes('deepConst'), 'nested const stays inside the first chunk');
  const bodyLines = boundaryChunk.content.replace(/\n$/, '').split('\n');
  assert.strictEqual(bodyLines[bodyLines.length - 1], '}', 'boundary chunk ends exactly at the closing top-level brace');
});

nodeTest.test('minified-line: forced internal splits identical through the delegation', (t) => {
  for (const overlap of [0, 3]) {
    const viaTemplate = GSDK.prototype.chunkFileContent(MIN_SRC, MIN_MAX, overlap);
    const direct = split.splitCodeContent(MIN_SRC, { maxChars: MIN_MAX, overlapLines: overlap });
    assert.deepStrictEqual(viaTemplate, direct, 'byte-identical via delegation');
    for (let i = 0; i < viaTemplate.length; i += 1) {
      const chunk = viaTemplate[i];
      assert.ok(chunk.content.length <= MIN_MAX, 'ceiling holds even with a guard carry');
      assert.ok(chunk.splitStrategy && chunk.endBoundary, 'forced records carry the split-decision fields');
      if (i < viaTemplate.length - 1) {
        assert.strictEqual(chunk.endBoundary, 'forced', 'single-line file: only mid-line cuts, marked forced');
        assert.strictEqual(chunk.splitStrategy, 'declaration', 'forced code edge records the language fallback');
      }
    }
    if (overlap === 0) {
      assert.strictEqual(viaTemplate.map((c) => c.content).join(''), MIN_SRC, 'overlap 0: splits reassemble the file byte-for-byte');
    } else {
      assert.ok(viaTemplate.map((c) => c.content).join('').length >= MIN_SRC.length, 'guard lines may duplicate content, never lose it');
    }
  }
});

nodeTest.test('docs-headings: chunkMarkdownContent ≡ splitMarkdownContent with heading markers', (t) => {
  const viaTemplate = GSDK.prototype.chunkMarkdownContent(DOC_HEADS, DOC_MAX, 0);
  const direct = split.splitMarkdownContent(DOC_HEADS, { maxChars: DOC_MAX, overlapLines: 0 });
  assert.ok(viaTemplate.length >= 2, 'doc fixture must split');
  assert.deepStrictEqual(viaTemplate, direct, 'byte-identical via delegation');
  const first = viaTemplate[0];
  assert.deepStrictEqual([first.splitStrategy, first.endBoundary], ['heading', 'heading'], 'true heading edge recorded');
  const next = viaTemplate[1];
  assert.ok(next.content.startsWith('## Beta'), 'successor starts exactly at the heading line — zero guard duplication');
});

// ---------------------------------------------------------------------------
// 2 — The null case through the delegation surface: small file = fullContent, null markers.
// ---------------------------------------------------------------------------
nodeTest.test('null-case: small file via the template returns single fullContent with null markers', (t) => {
  const records = GSDK.prototype.chunkFileContent(TINY_SRC, 5000, 0);
  assert.strictEqual(records.length, 1, 'one chunk only');
  assert.strictEqual(records[0].fullContent, true, 'fullContent flag preserved');
  assert.strictEqual(records[0].splitStrategy, null, 'splitStrategy null ONLY for fullContent');
  assert.strictEqual(records[0].endBoundary, null, 'endBoundary null ONLY for fullContent');
});

// ---------------------------------------------------------------------------
// 3 — Negative surface: non-string content bubbles the splitter TypeError via the shim.
// ---------------------------------------------------------------------------
nodeTest.test('error path: delegates bubble the pure splitter type guard unchanged', (t) => {
  const cases = [[42, 'chunkFileContent'], [null, 'chunkMarkdownContent']];
  for (const [input, method] of cases) {
    let thrown = null;
    try {
      GSDK.prototype[method](input, 100, 0);
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown, `${method}: must throw on non-string content`);
    assert.match(thrown.message, /must be a string/, 'bubble the splitter message, do not swallow');
    assert.strictEqual(thrown.constructor.name, 'TypeError', 'type preserved');
  }
});

// ---------------------------------------------------------------------------
// 4 — Static wiring proof: defaults are guard-lines 0 at every call site, and the
//     payload builders (not the text builders) carry the split-decision fields.
// ---------------------------------------------------------------------------
nodeTest.test('wiring: call-site defaults 0, split_strategy in payloads, text builders untouched', (t) => {
  const srcDir = nodePath.join(__dirname, '..', 'src');
  const cliSrc = nodeFs.readFileSync(nodePath.join(srcDir, 'cli.js'), 'utf8');
  const templateSrc = nodeFs.readFileSync(nodePath.join(srcDir, 'gsd-qdrant-template.js'), 'utf8');
  const configRef = nodeFs.readFileSync(nodePath.join(__dirname, '..', 'CONFIG-REFERENCE.txt'), 'utf8');

  assert.ok(cliSrc.includes("cliArgs['chunk-overlap'] || process.env.QDRANT_CHUNK_OVERLAP || '0'"), 'cli.js default is now 0; flag name (parsed as chunk-overlap) and env var unchanged');
  assert.ok(templateSrc.includes("options.QDRANT_CHUNK_OVERLAP || process.env.QDRANT_CHUNK_OVERLAP || '0'"), 'constructor fallback now 0');
  assert.ok(templateSrc.includes("process.env.QDRANT_CHUNK_OVERLAP || '0', 10"), 'sync-scope fallback now 0');
  assert.ok(templateSrc.includes('chunkMarkdownContent(content, 6000, 0)'), 'doc sync call site guard-lines 0');
  assert.ok(templateSrc.includes("require('./chunk-splitter')"), 'module-top require of the pure splitter');

  assert.ok(templateSrc.includes("buildChunkedCodePayload(filePath, fullContent, relPath, docIndex, chunkIdx, totalChunks, chunkData)"), 'code payload is a method (shape preserved)');
  const codeFnStart = templateSrc.indexOf('async buildChunkedCodePayload');
  const codeFn = templateSrc.slice(codeFnStart, templateSrc.indexOf('/** Build embedding text for a single chunked point */', codeFnStart));
  assert.ok(codeFn.includes('split_strategy: chunkData.splitStrategy'), 'code payload writes split_strategy');
  assert.ok(codeFn.includes('end_boundary: chunkData.endBoundary'), 'code payload writes end_boundary');

  const docFnStart = templateSrc.indexOf('async buildChunkedDocPayload');
  const docFn = templateSrc.slice(docFnStart, templateSrc.indexOf('/** Build embedding text for a markdown chunk */', docFnStart));
  assert.ok(docFn.includes('split_strategy:'), 'doc payload writes split_strategy');
  assert.ok(docFn.includes('end_boundary:'), 'doc payload writes end_boundary');

  // R004: embedding TEXT builders must NOT gain the new fields — extract the DEFINITIONS
  // (full signatures), not the sync-loop call sites whose window could overlap payloads.
  const codeTextStart = templateSrc.indexOf('buildChunkedCodeText(relPath, fullContent, payload)');
  const codeTextEnd = templateSrc.indexOf('async embedText(text)', codeTextStart);
  assert.ok(!templateSrc.slice(codeTextStart, codeTextEnd).includes('split_strategy'), 'code embedding header unchanged');
  const docTextStart = templateSrc.indexOf('buildChunkedDocText(relPath, fullContent, payload)');
  const docTextEnd = templateSrc.indexOf('/** Build payload for a markdown chunk */', docTextStart);
  assert.ok(!templateSrc.slice(docTextStart, docTextEnd).includes('split_strategy'), 'doc embedding header unchanged');

  assert.ok(/QDRANT_CHUNK_OVERLAP\s*=\s*0/.test(configRef), 'CONFIG-REFERENCE updated to 0');
  assert.ok(/GUARD LINES/i.test(configRef), 'documented as guard lines at forced edges, not char overlap');
});
