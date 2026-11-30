'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  applySymbolBoost,
  calculateLexicalSignal,
} = require('../src/re-ranking');

// ── Offline contract tests for the simplified lexical signal ────────────────
// M004/S03: symbolMultiplier reduced 1.5 → 1.2, sourceBoost contribution zeroed.
// The server-side full-text index BM25 (tokenizer `code`) already covers code
// identifiers + doc words, and path matching is applied by applyRecencyBoost.
// No Qdrant server, no network, no .gsd/ dependency — reads src/re-ranking.js only.

// Helper mirroring the MCP _lexicalRescue additive shape (index.js lines 249-267)
// so we can verify the clamp ≤1 without importing the MCP server entry point.
function mcpRescue(signal, baseScore) {
  let lexicalBoost = 0;
  if (signal.symbolMultiplier > 1) lexicalBoost += 0.08;
  lexicalBoost += Math.min(signal.sourceBoost, 0.12);
  if (lexicalBoost <= 0) return baseScore;
  return Math.min(1.0, baseScore + lexicalBoost);
}

test('calculateLexicalSignal: symbol match → symbolMultiplier === 1.2 (was 1.5)', () => {
  const result = { score: 0.5, source: 'src/other.js', symbolNames: ['buildQueryCache'] };
  const signal = calculateLexicalSignal(result, 'buildQueryCache');
  assert.strictEqual(signal.matchedSymbols >= 1, true);
  assert.strictEqual(signal.symbolMultiplier, 1.2);
});

test('calculateLexicalSignal: source token overlap → sourceBoost === 0 (diagnostic only)', () => {
  // Query token 'cache' overlaps both symbol path and source path 'src/cache.js'.
  const result = { score: 0.5, source: 'src/cache.js', symbolNames: ['buildQueryCache'] };
  const signal = calculateLexicalSignal(result, 'cache buildQueryCache');
  assert.strictEqual(signal.sourceBoost, 0, 'sourceBoost must be zeroed even on a source match');
  assert.ok(signal.matchedSourceTokens > 0, 'matchedSourceTokens remains as diagnostic evidence');
});

test('calculateLexicalSignal: parity when query matches nothing → multiplier 1, sourceBoost 0', () => {
  const result = { score: 0.6, source: 'src/cache.js', symbolNames: ['buildQueryCache'] };
  const signal = calculateLexicalSignal(result, 'totally-unrelated-token-xyzzy');
  assert.strictEqual(signal.symbolMultiplier, 1);
  assert.strictEqual(signal.sourceBoost, 0);
  assert.strictEqual(signal.matchedSymbols, 0);
});

test('calculateLexicalSignal: return signature unchanged (all four keys present)', () => {
  const signal = calculateLexicalSignal({ score: 0.5, source: 'a.js', symbolNames: ['alpha'] }, 'alpha');
  assert.deepStrictEqual(
    Object.keys(signal).sort(),
    ['matchedSourceTokens', 'matchedSymbols', 'sourceBoost', 'symbolMultiplier'],
  );
});

test('calculateLexicalSignal: never-throw degradation on null / undefined input', () => {
  assert.doesNotThrow(() => calculateLexicalSignal(null, null));
  assert.doesNotThrow(() => calculateLexicalSignal(undefined, undefined));
  assert.doesNotThrow(() => calculateLexicalSignal({ score: 0.5 }, null));
  assert.doesNotThrow(() => calculateLexicalSignal({}, 'alpha'));
  assert.doesNotThrow(() => calculateLexicalSignal({ score: 0.5, symbolNames: null }, 'alpha'));

  // null/undefined degrades to neutral parity, never a negative multiplier
  const neutral = calculateLexicalSignal(null, null);
  assert.strictEqual(neutral.symbolMultiplier, 1);
  assert.strictEqual(neutral.sourceBoost, 0);
});

test('applySymbolBoost: never subtractive — score never drops below its original', () => {
  const original = 0.42;
  const results = [{ score: original, source: 'src/cache.js', symbolNames: ['buildQueryCache'] }];
  applySymbolBoost(results, 'buildQueryCache cache');
  assert.ok(results[0].score >= original, 'boosted score must be ≥ original (additive, never lowers)');
});

test('applySymbolBoost: no match → score unchanged (pre-bump parity)', () => {
  const original = 0.55;
  const results = [{ score: original, source: 'src/cache.js', symbolNames: ['buildQueryCache'] }];
  applySymbolBoost(results, 'unrelated-token-xyzzy');
  assert.strictEqual(results[0].score, original);
});

test('applySymbolBoost: never throws on null/undefined results or query', () => {
  assert.doesNotThrow(() => applySymbolBoost(null, null));
  assert.doesNotThrow(() => applySymbolBoost(undefined, 'alpha'));
  assert.doesNotThrow(() => applySymbolBoost([{ score: 0.5, symbolNames: null }], null));
});

test('MCP rescue pattern: clamp ≤1 and additive only (replicates index.js _lexicalRescue)', () => {
  const signal = calculateLexicalSignal(
    { score: 1.0, source: 'src/cache.js', symbolNames: ['buildQueryCache'] },
    'buildQueryCache cache',
  );
  assert.strictEqual(signal.sourceBoost, 0);
  const clamped = mcpRescue(signal, 1.0);
  assert.ok(clamped <= 1.0, 'MCP rescue must clamp the rescued score to ≤1');
  assert.ok(clamped >= 1.0, 'rescued score never drops below base');
});
