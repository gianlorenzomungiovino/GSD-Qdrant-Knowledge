'use strict';
/* dev/fixture-corpus.js
 *
 * Shared deterministic fixture corpus and golden query set, used by BOTH dev
 * tools: dev/threshold-calibration.js (the threshold-calibration acceptance tool) and
 * dev/quantization-benchmark.js. The FIXTURE_FILES and GOLDEN_QUERIES blocks below were MOVED
 * verbatim (byte-identical strings, names, and query/labeledFile pairs) out of
 * dev/threshold-calibration.js — reuse, not a second copy, so the quantization
 * benchmark measures the SAME evidence base the threshold-calibration tool proved.
 *
 * Six synthetic source files (three code, three markdown prose notes) — a
 * deterministic corpus (no timestamps, no randomness), kept small by design:
 * this is a plumbing-quality harness, not a corpus benchmark, so measurement doesn't depend on what happens to be
 * stored in the real gsd_memory collection at run time (which would make the
 * report irreproducible on another day or machine).
 *
 * Pure data + exports. No side effects, no Qdrant/transformers imports, no fs:
 * consumers embed these strings through the exact same shipped path they use
 * today (chunk-splitter + bge-m3). Do not edit strings here without re-running
 * dev/threshold-calibration.js — downstream golden-query labels are coupled to
 * the exact fixture contents.
 *
 * Exports:
 *   FIXTURE_FILES   — object { relPath: content }, 6 synthetic source files
 *   GOLDEN_QUERIES  — golden query set with labeledFile expectations
 *   META            — { corpusFileCount, goldenQueryCount } for scope headers
 */

const FIXTURE_FILES = {
  'fixtures/widget-alpha.js': `// widget-alpha.js — fixture: rendering pipeline for the alpha widget.
function renderWidgetAlpha(surface, opts) {
  const layers = buildAlphaLayers(surface);
  return layers.map((layer) => paintAlphaLayer(layer, opts.tint));
}
function buildAlphaLayers(surface) {
  // background plate, then content, then border highlight
  return [surface.plate, surface.content, surface.highlight];
}
function paintAlphaLayer(layer, tint) {
  return { fill: tint, geometry: layer.geometry };
}
module.exports = { renderWidgetAlpha, buildAlphaLayers };
`,
  'fixtures/widget-beta.js': `// widget-beta.js — fixture: event handling for the beta widget.
function handleBetaEvents(events) {
  const accepted = events.filter((e) => e.kind === 'beta-input');
  return accepted.map(dispatchBetaAction);
}
function dispatchBetaAction(event) {
  switch (event.name) {
    case 'nudge': return nudgeWidgetBeta(event.target);
    case 'resize': return resizeWidgetBeta(event.rect);
    default: return null;
  }
}
module.exports = { handleBetaEvents, dispatchBetaAction };
`,
  'fixtures/cache-policy.js': `// cache-policy.js — fixture: LRU eviction policy for the retrieval cache.
function insertIntoCache(key, entry) {
  cacheEntries.delete(key);
  cacheEntries.set(key, entry);
  enforceCacheCapacity();
}
function enforceCacheCapacity() {
  while (cacheEntries.size > capacity) {
    const oldest = cacheEntries.keys().next().value;
    evictLeastRecent(oldest);
  }
}
function evictLeastRecent(key) {
  cacheEntries.delete(key);
}
module.exports = { insertIntoCache, enforceCacheCapacity, evictLeastRecent };
`,
  'fixtures/notes-calibration.md': `# Retrieval calibration notes

The primary score threshold decides which raw hits survive into the result list.
When fewer than the minimum pass count clear the primary threshold, the pipeline
retries with the fallback threshold so a thin query still returns something.
Tuning these thresholds trades precision against recall: a very high primary
threshold drops correct results that score below it; a very low fallback threshold
admits noise. Calibration means measuring how the final score moves when these
thresholds move — the whole point of the calibration tool.
`,
  'fixtures/scheduler-notes.md': `# Group scanning and result scheduling

The search gathers candidates per source file with a group size, scanning a wider
candidate budget than the final result limit. Grouping keeps several chunks from
the same file in the returned set, which matters when one answer spans multiple
adjacent chunks. The scan limit controls the candidate breadth before the top-k
slice trims the list down to the limit.
`,
  'fixtures/guard-lines.md': `# Guard lines at chunk edges

Chunk guards duplicate the last few lines of a chunk at a forced edge so a
mid-block split never loses context on the successor chunk. Guards apply only at
edges marked forced; clean structural boundaries carry zero overlap. The guard
line budget is capped so duplicated context cannot grow unbounded.
`,
};

const GOLDEN_QUERIES = [
  { query: 'render widget alpha surface layers painting', labeledFile: 'fixtures/widget-alpha.js' },
  { query: 'handle beta user input events dispatch actions', labeledFile: 'fixtures/widget-beta.js' },
  { query: 'cache eviction policy remove least recent entry', labeledFile: 'fixtures/cache-policy.js' },
  { query: 'what thresholds control retrieval calibration precision recall', labeledFile: 'fixtures/notes-calibration.md' },
  { query: 'guard lines duplicated forced chunk edges overlap budget', labeledFile: 'fixtures/guard-lines.md' },
];

const META = {
  corpusFileCount: Object.keys(FIXTURE_FILES).length,
  goldenQueryCount: GOLDEN_QUERIES.length,
};

module.exports = { FIXTURE_FILES, GOLDEN_QUERIES, META };
