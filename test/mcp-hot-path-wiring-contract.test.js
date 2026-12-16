'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// Source-level wiring contract for the MCP hot path (M005/S03-T2).
// index.js runs main() at require time, so it is NOT requireable in tests —
// this contract reads the source file and asserts the singleton + debounced
// trigger wiring exactly as the slice plan's done-when requires:
//   - require of shared-runtime.js present (path.join(__dirname, ...))
//   - exactly ONE occurrence of 'new GSDKnowledgeSync(' — inside the memoized
//     factory, not inside a tool handler
//   - 'getSharedSync(' present (promise-memoized singleton, one init per process)
//   - NO direct '.triggerIsolatedSync(' call in a tool handler (delegated to
//     the scheduler); the single allowed occurrence is the scheduler trigger
//     'getShared().then((s) => s.triggerIsolatedSync())'
//   - 'noteRetrieval' present (post-response scheduling is debounced, not immediate)
// Offline only: no Qdrant, no pipeline, no child process.
const INDEX_PATH = path.join(__dirname, '..', 'src', 'gsd-qdrant-mcp', 'index.js');
const src = fs.readFileSync(INDEX_PATH, 'utf8');

function countOccurrences(haystack, needle) {
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

test('shared-runtime is required from __dirname (relative, not npm-resolved)', () => {
  assert.match(
    src,
    /require\(path\.join\(__dirname,\s*'shared-runtime\.js'\)\)/,
    'index.js must require shared-runtime.js via path.join(__dirname, ...)',
  );
  assert.match(src, /getSharedSync/, 'getSharedSync must be destructured/used');
  assert.match(src, /getSyncDebounceMs/, 'getSyncDebounceMs must be used for the debounce window');
  assert.match(src, /createSyncTriggerScheduler/, 'createSyncTriggerScheduler must build the trigger scheduler');
});

test('exactly one `new GSDKnowledgeSync(` — inside the memoized factory, not a handler', () => {
  const occurrences = countOccurrences(src, 'new GSDKnowledgeSync(');
  assert.strictEqual(occurrences, 1, `expected exactly 1 'new GSDKnowledgeSync(' occurrence, found ${occurrences}`);

  // The single occurrence must live inside the getShared() factory fed to
  // getSharedSync(...) — i.e. getSharedSync((async) () => ... new GSDKnowledgeSync(...))
  // appears BEFORE the occurrence, and no tool handler constructs an instance.
  // The factory MUST await init() itself (getSharedSync memoizes the factory
  // promise, it does not call init() for you).
  const factoryIdx = src.search(/getSharedSync\((async\s*)?\(\)\s*=>/.source) !== -1 ? src.search(/getSharedSync\((async\s*)?\(\)\s*=>/) : src.indexOf('getSharedSync(() =>');
  assert.notStrictEqual(factoryIdx, -1, 'getSharedSync((async) () => factory) wiring is missing');
  const newsIdx = src.indexOf('new GSDKnowledgeSync(');
  assert.ok(factoryIdx < newsIdx, 'the instance must be constructed inside the getSharedSync factory');
  // Sanity: the factory opening must precede the instance within a few lines.
  const between = src.slice(factoryIdx, newsIdx);
  assert.ok(between.length < 400, 'instance construction should be inside the factory body, not far away');
  // The factory awaits init() — the getSharedSync contract.
  assert.match(src.slice(factoryIdx, newsIdx + 600), /await\s+instance\.init\(\)|await\s+sync\.init\(\)/, 'the singleton factory must await init()');

  // No per-call construction left: the old 'const sync = new GSDKnowledgeSync'
  // pattern inside handlers must be gone.
  assert.strictEqual(countOccurrences(src, 'const sync = new GSDKnowledgeSync('), 0);
  // Both handlers now await the shared singleton instead of init()-ing per call.
  assert.ok(countOccurrences(src, 'await getShared()') >= 2, 'both auto_retrieve and list_projects must use await getShared()');
  // No direct 'await sync.init()' left in the serving handlers.
  assert.strictEqual(countOccurrences(src, 'sync.init()'), 0);
});

test('triggerIsolatedSync is delegated to the scheduler — no direct call in handlers', () => {
  // Count code only: strip comment lines so prose mentions do not inflate the count.
  const code = src
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');

  // The old post-response direct call must be gone.
  assert.strictEqual(countOccurrences(code, 'sync.triggerIsolatedSync('), 0);

  // Exactly one triggerIsolatedSync reference may remain in CODE: inside the
  // scheduler trigger 'getShared().then((s) => s.triggerIsolatedSync())'.
  const occurrences = countOccurrences(code, 'triggerIsolatedSync');
  assert.strictEqual(occurrences, 1, `expected exactly 1 code triggerIsolatedSync reference (scheduler trigger), found ${occurrences}`);
  const idx = code.indexOf('triggerIsolatedSync');
  const lineStart = code.lastIndexOf('\n', idx) + 1;
  const lineEnd = code.indexOf('\n', idx);
  const line = code.slice(lineStart, lineEnd === -1 ? code.length : lineEnd);
  assert.match(line, /getShared\(\)\.then/, 'the remaining reference must be the scheduler trigger chained on getShared()');

  // The scheduler must be wired with the debounce env parser.
  assert.match(src, /debounceMs:\s*getSyncDebounceMs\(\)/, 'scheduler debounceMs must come from getSyncDebounceMs()');
});

test('post-response scheduling uses noteRetrieval (debounced, fire-and-forget)', () => {
  assert.ok(countOccurrences(src, 'noteRetrieval') >= 1, 'post-response must call scheduler.noteRetrieval()');
  // noteRetrieval must NOT be awaited (latency semantics unchanged).
  assert.strictEqual(countOccurrences(src, 'await syncScheduler.noteRetrieval'), 0);
  assert.strictEqual(countOccurrences(src, 'await syncScheduler'), 0);
});