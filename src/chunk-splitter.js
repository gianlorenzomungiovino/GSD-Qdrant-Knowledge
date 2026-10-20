'use strict';

/*
 * M001-S02 boundary-true chunk splitter.
 *
 * Why this module exists: R002 forbids any chunk ending inside an open block (brace-
 * depth > 0, mid-python-block, mid-doc-section) and R006 demands every chunk record
 * HOW it was produced, so the splitting decision must be computed — and be testable —
 * in isolation from the indexer. D012 fixes the decomposition as a PURE module (same
 * precedent as D011/chunk-expander.js): the template's chunk methods are class
 * instance methods needing config, so the only testable decomposition is this module
 * plus thin delegates in gsd-qdrant-template.js (S02-T3).
 *
 * Public contract (full polyglot proof: test/chunk-splitter-contract.test.js, S02-T2):
 *   splitCodeContent(content, { maxChars, overlapLines, lang })    →
 *   splitMarkdownContent(content, { maxChars, overlapLines })      →
 *     [{ content, startLine, endLine, fullContent, splitStrategy, endBoundary }]
 *
 * Invariants:
 *   - maxChars is a CEILING: no chunk content is longer (guard-carry chars are
 *     reserved for before packing the next chunk).
 *   - True boundaries: js/ts/jsx/css-like → brace-depth counter (pragmatic tokenizer
 *     skipping string literals, line/block comments and template literals — NOT a
 *     parser); .py → top-level def/class and dedent boundaries; .bat → :labels and
 *     post-goto/exit structure; markdown → ATX headings (# … ######).
 *   - When no true boundary fits, split internally at a newline (mid-line split only
 *     inside a forced chunk) and mark endBoundary 'forced'.
 *   - splitStrategy: 'declaration' for code splits, 'heading' / 'newline-fallback'
 *     for docs, null ONLY for the single fullContent chunk.
 *   - Surgical redundancy guard: at a forced edge (endBoundary === 'forced') with
 *     overlapLines > 0, the last min(overlapLines, 3) lines of the chunk are
 *     prepended to the NEXT chunk and its startLine adjusted. Clean-boundary
 *     successors never receive a guard — zero overlap there.
 *
 * Pure: no network, no class state, no require of the template.
 */
// docs-status: STABLE — contract proven by fixtures (selftest S02-T1, polyglot contract S02-T2);
//                template delegation + payload markers land in S02-T3

const MAX_GUARD_LINES = 3;

// ---------------------------------------------------------------------------
// Position arithmetic — standalone prefix table (cumulative char offsets per line)
// built once per split so the packer stays O(n); self-contained, no external helpers.
// ---------------------------------------------------------------------------
function linePrefixes(lines) {
  const prefixes = new Array(lines.length);
  let acc = 0;
  for (let i = 0; i < lines.length; i++) {
    prefixes[i] = acc;
    acc += lines[i].length + 1; // +1 for the newline character
  }
  return prefixes;
}

// ---------------------------------------------------------------------------
// Boundary detectors. Each returns isStart[i] === true when cutting BEFORE line i
// is a true structural boundary (i > 0). Deliberately pragmatic — counters, not
// parsers (R002's guarantee holds for the languages we index; unknown brace-
// carrying languages get the js-like counter as best effort).
// ---------------------------------------------------------------------------
function jsLikeBoundaryStarts(lines) {
  const n = lines.length;
  const isStart = new Array(n).fill(false);
  let depth = 0;
  let inBlock = false; // inside /* … */
  let inTpl = false;   // inside a ` template literal (may span lines)
  for (let i = 0; i < n; i++) {
    // A line starting at brace-depth 0 (and not inside a comment/template) begins a
    // top-level declaration — the previous chunk may end on the line before it.
    if (i > 0 && depth === 0 && !inBlock && !inTpl && lines[i].trim() !== '') {
      isStart[i] = true;
    }
    const line = lines[i];
    let j = 0;
    while (j < line.length) {
      const c = line[j];
      if (inBlock) {
        if (c === '*' && j + 1 < line.length && line[j + 1] === '/') { inBlock = false; j += 2; }
        else { j++; }
        continue;
      }
      if (inTpl) {
        if (c === '\\') j += 2;
        else if (c === '`') { inTpl = false; j++; }
        else j++;
        continue;
      }
      if (c === '/' && j + 1 < line.length && line[j + 1] === '*') { inBlock = true; j += 2; continue; }
      if (c === '/' && j + 1 < line.length && line[j + 1] === '/') break; // line comment to EOL
      if (c === '\'' || c === '"') {
        const q = c;
        j++;
        while (j < line.length) {
          if (line[j] === '\\') { j += 2; continue; }
          if (line[j] === q) { j++; break; }
          j++;
        }
        continue;
      }
      if (c === '`') { inTpl = true; j++; continue; }
      if (c === '{') depth++;
      else if (c === '}') depth = Math.max(0, depth - 1);
      j++;
    }
  }
  return isStart;
}

function pythonBoundaryStarts(lines) {
  const n = lines.length;
  const isStart = new Array(n).fill(false);
  const indentOf = (line) => (line.match(/^[ \t]*/))[0].length;
  let prevIdx = -1; // last non-blank, non-comment line
  for (let i = 0; i < n; i++) {
    const trimmed = lines[i].trim();
    const blank = trimmed === '' || trimmed.startsWith('#');
    if (i > 0 && !blank && indentOf(lines[i]) === 0) {
      // Top-level def/class starts a new declaration…
      if (/^(def|class)\s/.test(trimmed)) isStart[i] = true;
      // …and so does any top-level line right after an indented block (dedent edge).
      else if (prevIdx >= 0 && indentOf(lines[prevIdx]) > 0) isStart[i] = true;
    }
    if (!blank) prevIdx = i;
  }
  return isStart;
}

function batBoundaryStarts(lines) {
  const n = lines.length;
  const isStart = new Array(n).fill(false);
  let prevTrim = null;
  for (let i = 0; i < n; i++) {
    const t = lines[i].trim();
    if (i > 0 && t !== '') {
      // A :label opens a new section…
      if (/^:[A-Za-z0-9_\-]/.test(t)) isStart[i] = true;
      // …and so does the line right after a goto/exit (end of a section).
      else if (prevTrim && /^(goto|exit)\b/i.test(prevTrim)) isStart[i] = true;
    }
    if (t !== '') prevTrim = t;
  }
  return isStart;
}

function markdownBoundaryStarts(lines) {
  const n = lines.length;
  const isStart = new Array(n).fill(false);
  for (let i = 1; i < n; i++) {
    // ATX heading (same shape the indexer's doc metadata reads) = new doc section.
    if (/^#{1,6}\s+/.test(lines[i].trim())) isStart[i] = true;
  }
  return isStart;
}

// ---------------------------------------------------------------------------
// Guard source: the last k LINES of a chunk body. A trailing newline's empty
// split artifact is NOT a line — drop it so the guard never carries blank tails
// (that phantom '' was polluting forced-edge guards and eating ceiling budget).
// ---------------------------------------------------------------------------
function takeTailLines(body, k) {
  if (k <= 0) return [];
  const arr = body.split('\n');
  if (body.endsWith('\n')) arr.pop();
  // A carry of the WHOLE chunk is pure redundancy and would breach the maxChars
  // ceiling (e.g. a single minified line with overlapLines > 0): drop the guard.
  if (arr.length <= k) return [];
  return arr.slice(-k);
}

// ---------------------------------------------------------------------------
// The packer: greedy line packing to the maxChars ceiling, preferring the LAST
// true boundary that still fits; forced newline cuts only when none does. The
// guard of a forced chunk is measured and reserved BEFORE packing the next one,
// so the ceiling can never be broken by carried lines.
// ---------------------------------------------------------------------------
function splitContent(content, options, isCode) {
  const maxChars = Math.max(1, Math.floor(Number(options.maxChars) || 1500));
  const overlapLines = Math.max(0, Math.floor(Number(options.overlapLines) || 0));

  const lines = content.split('\n');
  const n = lines.length;

  // Small files: single fullContent chunk — the only null-labeled record.
  if (content.length <= maxChars) {
    return [{
      content,
      startLine: 1,
      endLine: n,
      fullContent: true,
      splitStrategy: null,
      endBoundary: null,
    }];
  }

  const prefixes = linePrefixes(lines);
  let isStart;
  if (isCode) {
    const lang = String(options.lang || '').toLowerCase();
    if (/py/.test(lang)) isStart = pythonBoundaryStarts(lines);
    else if (/bat|cmd/.test(lang)) isStart = batBoundaryStarts(lines);
    else isStart = jsLikeBoundaryStarts(lines); // js/ts/jsx/css + best effort for unknown
  } else {
    isStart = markdownBoundaryStarts(lines);
  }

  const cleanLabel = isCode ? 'declaration' : 'heading';
  const forcedStrategy = isCode ? 'declaration' : 'newline-fallback';
  const lastLine = n - 1;

  const out = [];
  let cur = 0;        // chunk start line (0-based)
  let off = 0;        // char offset within cur (non-zero only inside a forced mid-line split)
  let guardCarry = ''; // guard lines prepended to the chunk currently being packed
  let guardCount = 0;

  while (true) {
    const absStart = prefixes[cur] + off;
    const startLineIdx = cur;
    const currentGuardCount = guardCount;
    const budget = Math.max(1, maxChars - guardCarry.length);
    const remaining = content.length - absStart;

    if (remaining <= budget) {
      // Tail: everything left fits — the file end is a clean end (EOF boundary is
      // labelled as the clean type; there is no successor to guard anyway).
      out.push({
        content: guardCarry + content.slice(absStart),
        startLine: startLineIdx + 1 - currentGuardCount,
        endLine: n,
        fullContent: false,
        splitStrategy: cleanLabel,
        endBoundary: cleanLabel,
      });
      break;
    }

    // Largest line index that fits entirely inside the budget.
    let maxEnd = cur - 1;
    for (let e = cur; e <= lastLine; e++) {
      const endAbs = e < lastLine ? prefixes[e] + lines[e].length + 1 : prefixes[e] + lines[e].length;
      if (endAbs - absStart <= budget) maxEnd = e;
      else break;
    }

    // Prefer the LAST true boundary that fits (fewest, largest legal chunks).
    let cutAfter = -1;
    for (let e = Math.min(maxEnd, lastLine - 1); e >= cur; e--) {
      if (isStart[e + 1]) { cutAfter = e; break; }
    }

    let body;
    let endLineIdx;
    if (cutAfter >= 0) {
      const endAbs = prefixes[cutAfter + 1];
      body = content.slice(absStart, endAbs);
      endLineIdx = cutAfter;
      cur = cutAfter + 1; off = 0;
      out.push({
        content: guardCarry + body,
        startLine: startLineIdx + 1 - currentGuardCount,
        endLine: endLineIdx + 1,
        fullContent: false,
        splitStrategy: cleanLabel,
        endBoundary: cleanLabel,
      });
      guardCarry = ''; guardCount = 0; // clean edge → NO guard on the successor
    } else if (maxEnd >= cur) {
      const endAbs = maxEnd < lastLine ? prefixes[maxEnd] + lines[maxEnd].length + 1 : prefixes[maxEnd] + lines[maxEnd].length;
      body = content.slice(absStart, endAbs);
      endLineIdx = maxEnd;
      cur = maxEnd + 1; off = 0;
      out.push({
        content: guardCarry + body,
        startLine: startLineIdx + 1 - currentGuardCount,
        endLine: endLineIdx + 1,
        fullContent: false,
        splitStrategy: forcedStrategy,
        endBoundary: 'forced',
      });
      const tail = takeTailLines(body, Math.min(overlapLines, MAX_GUARD_LINES));
      guardCarry = tail.length > 0 ? tail.join('\n') + '\n' : '';
      guardCount = tail.length;
    } else {
      // Not even one line fits — mid-line cut, permitted ONLY inside a forced chunk.
      const endAbs = absStart + budget;
      body = content.slice(absStart, endAbs);
      endLineIdx = cur; // same line
      off = endAbs - prefixes[cur];
      out.push({
        content: guardCarry + body,
        startLine: startLineIdx + 1 - currentGuardCount,
        endLine: endLineIdx + 1,
        fullContent: false,
        splitStrategy: forcedStrategy,
        endBoundary: 'forced',
      });
      const tail = takeTailLines(body, Math.min(overlapLines, MAX_GUARD_LINES));
      guardCarry = tail.length > 0 ? tail.join('\n') + '\n' : '';
      guardCount = tail.length;
    }
  }

  return out;
}

/**
 * Split source code at true declaration boundaries.
 * options: { maxChars (ceiling), overlapLines (guard at forced edges), lang }
 */
function splitCodeContent(content, options = {}) {
  if (typeof content !== 'string') throw new TypeError('splitCodeContent: content must be a string');
  return splitContent(content, options, true);
}

/**
 * Split markdown at ATX heading boundaries, newline-fallback marked forced.
 * options: { maxChars (ceiling), overlapLines (guard at forced edges) }
 */
function splitMarkdownContent(content, options = {}) {
  if (typeof content !== 'string') throw new TypeError('splitMarkdownContent: content must be a string');
  return splitContent(content, options, false);
}

module.exports = {
  splitCodeContent,
  splitMarkdownContent,
};
