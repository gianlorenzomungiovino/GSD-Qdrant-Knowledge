/**
 * Re-ranking Module
 *
 * Applies recency boost, path matching, and symbol/source name boosting to Qdrant search results.
 * Results with recent lastModified timestamps get a +0.05 score boost,
 * results whose source paths contain query words get an additional +0.15 boost,
 * and results containing exact token matches on symbolNames get a ×1.2 score multiplier.
 * (M004/S03: the redundant source-path token-overlap boost is zeroed — path matching is
 *  already applied by applyRecencyBoost (+0.15) and code/doc identifiers are covered by
 *  the server-side full-text index BM25.)
 */


function extractTokens(query) {
  if (!query || typeof query !== 'string') return [];

  const normalized = query
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .trim();

  const tokens = normalized.split(/[\s\-_/\\.]+/);
  return tokens.filter(t => t.length >= 2);
}

function sourceToTokens(source) {
  if (!source || typeof source !== 'string') return [];

  const normalized = source
    .replace(/\\/g, '/')
    .split('/')
    .join(' ')
    .replace(/\.[a-z0-9]+$/i, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase();

  return normalized
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function calculateLexicalSignal(result, rawQuery) {
  if (!result || typeof result.score !== 'number' || !rawQuery || typeof rawQuery !== 'string') {
    return { symbolMultiplier: 1, sourceBoost: 0, matchedSymbols: 0, matchedSourceTokens: 0 };
  }

  const tokens = extractTokens(rawQuery);
  if (tokens.length === 0) {
    return { symbolMultiplier: 1, sourceBoost: 0, matchedSymbols: 0, matchedSourceTokens: 0 };
  }

  const symbols = Array.isArray(result.symbolNames) ? result.symbolNames : [];
  let matchedSymbols = 0;

  for (const token of tokens) {
    for (const sym of symbols) {
      if (typeof sym === 'string' && sym.toLowerCase().includes(token)) {
        matchedSymbols++;
        break;
      }
    }
  }

  const sourceTokens = new Set(sourceToTokens(result.source));
  let matchedSourceTokens = 0;
  for (const token of tokens) {
    if (sourceTokens.has(token)) matchedSourceTokens++;
  }

  // M004/S03 (D037/D043): the server-side full-text index BM25 (tokenizer `code`)
  // already covers code identifiers and doc words, and path matching is already
  // applied by applyRecencyBoost (+0.15). The redundant local lexical rescue is
  // therefore simplified:
  //   - symbolMultiplier drops 1.5 → 1.2 (mild, non-subtractive signal only);
  //   - sourceBoost contribution is zeroed (returns 0 even on a source match);
  //     matchedSourceTokens stays as a diagnostic field only.
  // Return signature is unchanged so applySymbolBoost (CLI runContext) and the
  // _lexicalRescue branch in gsd-qdrant-mcp/index.js stay intact and never throw.
  // Pre-bump parity when no match: symbolMultiplier=1, sourceBoost=0.
  return {
    symbolMultiplier: matchedSymbols > 0 ? 1.2 : 1,
    sourceBoost: 0,
    matchedSymbols,
    matchedSourceTokens,
  };
}

function applySymbolBoost(results, rawQuery) {
  if (!results || results.length === 0 || !rawQuery || typeof rawQuery !== 'string') return results;

  let boostedCount = 0;
  let sourceBoostedCount = 0;

  for (const result of results) {
    if (!result || typeof result.score !== 'number') continue;

    const signal = calculateLexicalSignal(result, rawQuery);

    if (signal.symbolMultiplier > 1) {
      result.score *= signal.symbolMultiplier;
      boostedCount++;
    }

    if (signal.sourceBoost > 0) {
      result.score = Math.min(1.0, result.score + signal.sourceBoost);
      sourceBoostedCount++;
    }
  }

  return results;
}

function applyRecencyBoost(results, optionsOrDays = 30, rawQuery) {
  let days;
  let enablePathMatch = true;

  if (typeof optionsOrDays === 'object') {
    days = typeof optionsOrDays.days === 'number' ? optionsOrDays.days : 30;
    enablePathMatch = optionsOrDays.pathMatch !== false;
  } else {
    days = Number(optionsOrDays) || 30;
  }

  if (!results || results.length === 0) return results;

  const query = (rawQuery && rawQuery.trim())
    ? rawQuery.trim()
    : (results[0] && typeof results[0]._query === 'string' ? results[0]._query : '');

  const now = Date.now();
  const recentCutoffMs = now - days * 86400000;

  let totalBoost = 0;

  for (const result of results) {
    if (!result || typeof result.score !== 'number') continue;

    let boost = 0;

    const lastMod = result.lastModified ? parseInt(result.lastModified, 10) : null;
    if (lastMod && lastMod * 1000 > recentCutoffMs) {
      boost += 0.05;
    }

    if (enablePathMatch && result.source && query.length >= 3) {
      const lowerSource = String(result.source).toLowerCase();
      const words = query.split(/\s+/).filter(w => w.length >= 3);

      for (const word of words) {
        if (lowerSource.includes(word.toLowerCase())) {
          boost += 0.15;
          break;
        }
      }
    }

    totalBoost += boost;
    result.score = Math.min(1.0, result.score + boost);
  }

  return results;
}

function estimateTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  return Math.ceil(text.length / 4);
}

function trimResultsByTokenBudget(results, options = {}) {
  const maxTokens = typeof options.maxTokens === 'number' ? options.maxTokens : 4000;
  const maxCharsPerResult = typeof options.maxCharsPerResult === 'number' ? options.maxCharsPerResult : 500;

  if (!results || results.length === 0) {
    return { trimmed: false, originalCount: 0, finalCount: 0 };
  }

  let totalTokens = 0;
  for (const r of results) {
    if (!r) continue;
    const textFields = [r.content, r.summary, r.text].filter(Boolean);
    for (const field of textFields) {
      totalTokens += estimateTokens(field);
    }
  }

  if (totalTokens <= maxTokens) {
    return { trimmed: false, originalCount: results.length, finalCount: results.length };
  }

  const originalCount = results.length;

  // D015 found-precedence trimming: process records in ASCENDING effective score,
  // treating score null (adjacency records) as the lowest — adjacency truncates
  // FIRST and a found (scored) chunk is truncated ONLY if the budget is still
  // exceeded after all adjacency has been trimmed. Budgets and signature unchanged.
  const effectiveScore = (r) => (r && typeof r.score === 'number') ? r.score : Number.NEGATIVE_INFINITY;
  // D015 found-precedence trimming + D016 subject-majority fill priority: within
  // the adjacency group (all score null), records belonging to files with FEWER
  // found hits truncate FIRST — the file the query is about (its adjacency was
  // stamped _adjacency_priority by expandFlatResults = found-hit count) keeps its
  // interior longest. Found chunks still truncate only after ALL adjacency.
  const adjacencyPriority = (r) => (r && typeof r._adjacency_priority === 'number') ? r._adjacency_priority : 0;
  const order = results.map((entry, index) => ({ entry, index }));
  order.sort((a, b) => {
    const ea = effectiveScore(a.entry);
    const eb = effectiveScore(b.entry);
    if (ea !== eb) return ea < eb ? -1 : 1;
    const pa = adjacencyPriority(a.entry);
    const pb = adjacencyPriority(b.entry);
    if (pa !== pb) return pa - pb;
    return a.index - b.index;
  });

  let runningTokens = totalTokens;
  for (const { entry: r } of order) {
    if (runningTokens <= maxTokens) break;
    if (!r) continue;
    if (r.content && typeof r.content === 'string' && r.content.length > maxCharsPerResult) {
      const trimmed = r.content.slice(0, maxCharsPerResult);
      runningTokens -= estimateTokens(r.content) - estimateTokens(trimmed);
      r.content = trimmed;
      r._truncated = true;
    }
    if (r.text && typeof r.text === 'string' && r.text.length > maxCharsPerResult) {
      const trimmed = r.text.slice(0, maxCharsPerResult);
      runningTokens -= estimateTokens(r.text) - estimateTokens(trimmed);
      r.text = trimmed;
      r._truncated = true;
    }
  }

  return { trimmed: true, originalCount, finalCount: results.length };
}

/**
 * Never-subtractive server-side BM25 re-score boost (S02-T2, D035).
 *
 * Mirrors the bounded additive `bm25Term` in calculateCompositeScore (`bm25 * 0.10`,
 * clamped to [0,1]) but applied to an item's presented `score` — used by the CLI
 * runContext path, where the found-list filter stays on the raw Qdrant score before
 * the boosts and bm25 only participates in the re-ranking/top-N ordering by adding.
 *
 * bm25Map is the normalized id→bounded-[0,1] Map returned by bm25Rescore. Items whose
 * id is absent or whose bm25 is <=0 are returned unchanged, so a missing full-text
 * index or a failed text query (empty/skipped map) leaves the path identical to
 * pre-bump (bm25=0) and never throws. This never subtracts.
 */
function applyBm25Boost(results, bm25Map) {
  if (!bm25Map || bm25Map.size === 0) return results;
  return results.map(item => {
    const bm25 = bm25Map.get(item.id);
    if (!bm25 || bm25 <= 0) return item;
    return { ...item, score: Math.min(1, item.score + bm25 * 0.10) };
  });
}

/**
 * Sort search results: different files keep score order (desc), same file sorts by startLine asc.
 * Used by both cli.js (context command) and gsd-qdrant-mcp/index.js (auto_retrieve tool).
 * @param {Array} hits - Array of Qdrant hit objects with payload containing startLine, chunkIndex, _parent_file
 * @returns {Array} Sorted hits
 */
function sortChunksByPosition(hits) {
  return [...hits].sort((a, b) => {
    const parentIdA = a.payload?._parent_file || '';
    const parentIdB = b.payload?._parent_file || '';

    // Different files: keep score order (descending by score)
    if (parentIdA !== parentIdB) return b.score - a.score;

    // Same file: sort by startLine ascending, then chunkIndex as tiebreaker
    const lineA = a.payload?.startLine ?? 0;
    const lineB = b.payload?.startLine ?? 0;
    if (lineA !== lineB) return lineA - lineB;

    // Fallback to chunkIndex for same-line chunks
    const idxA = a.payload?.chunkIndex ?? 0;
    const idxB = b.payload?.chunkIndex ?? 0;
    return idxA - idxB;
  });
}

/**
 * Format search results for output: token estimation, trimming, and cleanup.
 * Shared logic between cli.js (context command) and gsd-qdrant-mcp/index.js (auto_retrieve).
 * @param {Array} ranked - Ranked result objects
 * @param {object} options - Configuration
 * @param {number} options.maxTokens - Token budget (default 4000)
 * @param {number} options.maxCharsPerResult - Max chars per result (default 500)
 * @returns {{ results: Array, trimmedInfo: object|null }} Formatted results and trim info
 */
function formatResultsForOutput(ranked, options = {}) {
  const maxTokens = typeof options.maxTokens === 'number' ? options.maxTokens : 4000;
  const maxCharsPerResult = typeof options.maxCharsPerResult === 'number' ? options.maxCharsPerResult : 500;

  // Token estimation
  let totalTokens = 0;
  for (const r of ranked) {
    if (!r) continue;
    const textFields = [r.content, r.summary, r.text].filter(Boolean);
    for (const field of textFields) {
      totalTokens += estimateTokens(field);
    }
  }

  // Trim results if over token budget
  let trimmedInfo = null;
  try {
    trimmedInfo = trimResultsByTokenBudget(ranked, { maxTokens, maxCharsPerResult });
  } catch (_) { /* non-fatal — proceed with untrimmed */ }

  // Surface truncation as an explicit output field (the agent must SEE which
  // chunk interiors were cut, so it can ask for more) instead of hiding the
  // internal _truncated flag.
  for (const r of ranked) {
    if (!r) continue;
    if ('_truncated' in r) {
      if (r._truncated === true) r.truncated = true;
      delete r._truncated;
    }
  }

  const coverage = computeFileCoverage(ranked);
  return { results: ranked, trimmedInfo, totalTokens, coverage };
}

/**
 * Per-file coverage of the presented result set: for every source whose chunks
 * carry chunk-index coordinates, report how many of its totalChunks were
 * presented WHOLE (not head/tail slices, not arbiter-truncated), which indices
 * appear, and whether the file is COMPLETE (all chunks whole). This is the
 * reuse signal: an agent reading it knows exactly what it got and what it must
 * ask for again. Computed AFTER trimming, from the final presented records only.
 * @returns {Array} [{source, totalChunks, presentedChunks, fullChunks, slicedChunks, complete}]
 * sorted complete-first, then by source.
 */
function computeFileCoverage(ranked) {
  const byFile = new Map();
  for (const r of ranked) {
    if (!r) continue;
    const ci = Number(r.chunkIndex);
    const tc = Number(r.totalChunks);
    if (!Number.isInteger(ci) || !Number.isInteger(tc) || tc < 1 || ci < 0 || ci >= tc) continue;
    if (!r.source) continue;
    const key = r._parent_file || r.source;
    const e = byFile.get(key) || { source: r.source, totalChunks: tc, presented: [], full: 0, sliced: 0 };
    const whole = !(r.role === 'head' || r.role === 'tail' || r.truncated === true);
    e.presented.push(ci);
    if (whole) e.full += 1; else e.sliced += 1;
    byFile.set(key, e);
  }
  const out = [...byFile.values()].map((e) => {
    const unique = [...new Set(e.presented)].sort((a, b) => a - b);
    return {
      source: e.source,
      totalChunks: e.totalChunks,
      presentedChunks: unique,
      fullChunks: e.full,
      slicedChunks: e.sliced,
      complete: unique.length === e.totalChunks && e.full === e.totalChunks,
    };
  });
  out.sort((a, b) => (b.complete === true ? 1 : 0) - (a.complete === true ? 1 : 0) || a.source.localeCompare(b.source));
  return out;
}

/**
 * Calculate a composite relevance score from similarity, recency, importance, and project boosts.
 *
 * Formula: 0.6 × similarity + 0.15 × recency + 0.05 × importance + reusableBoost + crossProjectBoost + sameProjectBoost
 *
 * - similarity: base semantic search score (0–1)
 * - recency: 1 − min(1, ageInDays / 30), where ageInDays = (now − timestampMs) / 86400000
 * - importance: (importanceValue / 5), clamped to [0, 1]
 * - reusableBoost: +0.08 if reusable === true
 * - crossProjectBoost: +0.06 if project_id differs from the caller's projectId
 * - sameProjectBoost: +0.04 if project_id matches the caller's projectId
 *
 * Used by both CLI (context command) and MCP (auto_retrieve tool) for unified ranking.
 *
 * @param {object} params
 * @param {number} params.similarity - Base semantic score (0–1)
 * @param {number} params.timestamp - lastModified timestamp in milliseconds
 * @param {number} [params.importance] - Importance value 1–5 (default 1)
 * @param {boolean} [params.reusable] - Whether the result is marked reusable (default false)
 * @param {string} [params.projectId] - Project ID of the result
 * @param {string} [params.callerProjectId] - Project ID of the caller (for cross/same-project boost)
 * @param {number} [params.bm25] - Server-side BM25 re-score contribution, bounded [0,1] (default 0).
 *   Monotonic-additive: it only ever ADDS a bounded +0.10 term, never subtracts, so the composite
 *   stays the final arbiter and thresholds/budgets are unchanged (D035). With bm25 absent/0 the
 *   result is identical to the pre-bump composite.
 * @returns {number} Composite score clamped to [0, 1]
 */
function calculateCompositeScore({
  similarity,
  timestamp,
  importance = 1,
  reusable = false,
  projectId,
  callerProjectId,
  bm25 = 0,
}) {
  const now = Date.now();

  // Base similarity (0–1)
  const sim = Math.max(0, Math.min(1, Number(similarity) || 0));

  // Recency: 1 − min(1, ageInDays / 30)
  const ts = timestamp != null ? Number(timestamp) : now;
  const ageMs = now - ts;
  const ageInDays = Math.max(0, ageMs / 86400000);
  const recency = Math.max(0, Math.min(1, 1 - ageInDays / 30));

  // Importance: (value / 5), clamped to [0, 1]
  const imp = Math.max(0, Math.min(1, Number(importance) / 5));

  // Boosts
  const reusableBoost = reusable ? 0.08 : 0;
  const crossProjectBoost = projectId && projectId !== callerProjectId ? 0.06 : 0;
  const sameProjectBoost = projectId && projectId === callerProjectId ? 0.04 : 0;

  // BM25 monotonic-additive contribution (bounded [0,1]): only ever adds, never subtracts.
  // Absent/0 -> identical to the pre-bump composite (thresholds/budgets unchanged).
  const bm25Term = Math.max(0, Math.min(1, Number(bm25) || 0)) * 0.10;

  // Composite score
  const score = sim * 0.6 + recency * 0.15 + imp * 0.05 + reusableBoost + crossProjectBoost + sameProjectBoost + bm25Term;

  return Math.max(0, Math.min(1, score));
}

/**
 * Format search results as a markdown table for CLI output.
 *
 * Produces a structured output with:
 * - Header line showing detected patterns in bold
 * - Markdown table with columns: File | Descrizione | Progetto | Tecnica
 * - Footer sections (### File) with truncated content snippets
 *
 * @param {Array} rankedResults - Ranked result objects (each with source, summary, project_id, type, language, content, score)
 * @param {object} topPatterns - Pattern detection result { categories: { [category]: [label] } }
 * @returns {{ header: string, table: string, footers: string }} Formatted output components
 */
// ── ANSI styling helpers ────────────────────────────────────────────
// Colours are emitted only when stdout is a real terminal (or GSD_QDRANT_COLOR
// is forced). Piped output (tests, non-TTY) stays plain, so the shipped
// integration tests that grep for box borders keep matching unchanged.
const ANSI = {
  bold: '\x1b[1m', dim: '\x1b[2m', cyan: '\x1b[36m', yellow: '\x1b[33m',
  magenta: '\x1b[35m', green: '\x1b[32m', red: '\x1b[31m', reset: '\x1b[0m',
  brightCyan: '\x1b[96m', brightGreen: '\x1b[92m', brightYellow: '\x1b[93m',
};
function colorOn() {
  const env = process.env.GSD_QDRANT_COLOR;
  if (env === 'never') return false;
  if (env === 'always') return true;
  return !!(typeof process !== 'undefined' && process.stdout && process.stdout.isTTY);
}
function colorize(text, code) {
  if (!code || !colorOn()) return text;
  return code + text + ANSI.reset;
}
// Visible width of a string ignoring ANSI escape codes.
function visibleLen(s) {
  return String(s).replace(/\x1b\[[0-9;]*m/g, '').length;
}
function truncate(str, width) {
  const s = String(str);
  if (s.length <= width) return s;
  return s.slice(0, Math.max(width - 1, 0)) + '…';
}
function padCell(visibleStr, width, code) {
  const pad = Math.max(width - visibleStr.length, 0);
  return (code ? colorize(visibleStr, code) : visibleStr) + ' '.repeat(pad);
}

function formatResultsForTable(rankedResults, topPatterns) {
  // ── Header: detected patterns in bold cyan ─────────────────────────
  let header = '';
  try {
    const cats = topPatterns && topPatterns.categories ? topPatterns.categories : {};
    const allLabels = Object.values(cats).flatMap(arr =>
      Array.isArray(arr) ? arr.map(item => typeof item === 'string' ? item : item.label) : []
    );
    if (allLabels.length > 0) {
      header = colorize('Detected patterns: ' + allLabels.join(', '), ANSI.bold + ANSI.cyan) + '\n\n';
    }
  } catch (_) { /* non-fatal — proceed without header */ }

  // ── Build rows first, then compute column widths ───────────────────
  // File column is a PLANED relative path (no markdown anchor) so a terminal
  // never wraps mid-token: the `[path](#anchor)` form broke the box on long
  // paths. Paths are truncated to the fitted column width.
  const rows = [];
  try {
    if (rankedResults && Array.isArray(rankedResults)) {
      for (const result of rankedResults) {
        if (!result) {
          rows.push({ file: '—', desc: '—', project: '—', technique: '—' });
          continue;
        }
        const source = result.source || '—';
        const summary = result.summary || '—';
        const desc = summary.length > 80 ? summary.slice(0, 77) + '...' : summary;
        const project = result.project_id || '—';
        const type = result.type || 'unknown';
        const language = result.language || '';
        const technique = language ? `${type}/${language}` : type;
        rows.push({ file: source, desc, project, technique });
      }
    }
  } catch (_) { /* non-fatal — rows may be partial */ }

  // ── Compute + FIT column widths: span the full terminal width ──────────
  // Columns grow to their content length (uncapped) and are scaled to fill the
  // terminal; text is truncated ONLY when the terminal is too narrow.
  const floors = { file: 12, desc: 14, project: 10, technique: 8 };
  const headerMin = { file: 'File'.length + 1, desc: 'Descrizione'.length + 1, project: 'Progetto'.length + 1, technique: 'Tecnica'.length + 1 }
  const desired = { file: 0, desc: 0, project: 0, technique: 0 };
  for (const row of rows) {
    desired.file = Math.max(desired.file, row.file.length);
    desired.desc = Math.max(desired.desc, row.desc.length);
    desired.project = Math.max(desired.project, row.project.length);
    desired.technique = Math.max(desired.technique, row.technique.length);
  }
  desired.file = Math.max(desired.file + 1, headerMin.file, floors.file);
  desired.desc = Math.max(desired.desc + 1, headerMin.desc, floors.desc);
  desired.project = Math.max(desired.project + 1, headerMin.project, floors.project);
  desired.technique = Math.max(desired.technique + 1, headerMin.technique, floors.technique);

  const terminalCols = (typeof process !== 'undefined' && process.stdout && process.stdout.columns) || 80;
  // 5 = corners (2) + separators (n-1=3): rows and borders share this exact width
  const avail = Math.max(floors.file + floors.desc + floors.project + floors.technique, terminalCols - 5);
  const sum = () => desired.file + desired.desc + desired.project + desired.technique;
  // Scale to avail: grow columns proportionally if there is spare width, shrink
  // proportionally (never below floors) if the terminal is too narrow.
  const w = { ...desired };
  if (sum() < avail) {
    const extra = avail - sum();
    for (const c of ['file', 'desc', 'project', 'technique']) {
      w[c] = desired[c] + Math.round(extra * (desired[c] / sum()));
    }
  } else if (sum() > avail) {
    const scale = avail / sum();
    for (const c of ['file', 'desc', 'project', 'technique']) {
      w[c] = Math.max(floors[c], Math.floor(desired[c] * scale));
    }
    // top up the remainder onto the file column so the table spans avail exactly
    let total = w.file + w.desc + w.project + w.technique;
    if (total < avail) w.file += avail - total;
  }
  const widths = [w.file, w.desc, w.project, w.technique];

  // ── Render ASCII box-drawing table with ANSI colours (bold header row) ──
  // Borders bold bright cyan so they stand out from the plain cell text. Each cell
  // occupies exactly its column width (' ' + padded content), so rows align with the
  // border corners (no stray wrap).
  const borderColor = ANSI.bold; // uniform white borders + intersections
  const sep = (wd) => colorize('─'.repeat(Math.max(wd, 1)), borderColor);
  const border = (left, mid, right) => left + widths.map(sep).join(mid) + right + '\n';
  const bar = colorize('│', borderColor);
  const cell = (content, wd, code) => {
    const v = truncate(content, wd - 1);
    return ' ' + (code ? colorize(v, code) : v) + ' '.repeat(Math.max((wd - 1) - v.length, 0));
  };
  const rowLine = (cells, codes) =>
    bar + cells.map((c, i) => cell(c, widths[i], codes[i])).join(bar) + bar + '\n';

  let table = border('┌', '┬', '┐');
  table += rowLine(['File', 'Descrizione', 'Progetto', 'Tecnica'],
    [ANSI.bold + ANSI.cyan, ANSI.bold + ANSI.cyan, ANSI.bold + ANSI.cyan, ANSI.bold + ANSI.cyan]);
  table += border('├', '┼', '┤');
  for (const row of rows) {
    table += rowLine([row.file, row.desc, row.project, row.technique],
      [ANSI.cyan, '', ANSI.yellow, ANSI.magenta]);
  }
  table += border('└', '┴', '┘');
  table += '\n';

  // ── Footers: empty — file content snippets are NOT printed in CLI output ──
  // Related concepts and documentation are appended separately via formatConceptsSection.
  let footers = '';

  return { header, table, footers };
}

/**
 * Format related concepts and documentation as markdown sections for CLI output.
 *
 * Produces:
 *   - "## Concetti correlati" with a numbered list (when concepts array is non-empty)
 *   - "## Documentazione correlata" with grouped doc entries (when relatedDocs array is non-empty)
 *
 * Each section is wrapped in try/catch so a formatting error in one does not
 * prevent the other from rendering.  Long descriptions are truncated to 120 chars.
 *
 * @param {Array<Object>|null|undefined} concepts — related concepts from findRelatedConcepts: [{name, description, source, score}, ...]
 * @param {Array<Object>|null|undefined} relatedDocs — related docs from findRelatedDocs: [{ids, docPaths, descriptions}, ...]
 * @returns {string} markdown-formatted sections or empty string when both inputs are empty
 */
function formatConceptsSection(concepts, relatedDocs) {
  const conceptList = Array.isArray(concepts) ? concepts : [];
  const docGroups = Array.isArray(relatedDocs) ? relatedDocs : [];

  // If both arrays are empty, return early
  if (conceptList.length === 0 && docGroups.length === 0) {
    return '';
  }

  let output = '';

  // ── Concepts section ─────────────────────────────────────────────────
  try {
    if (conceptList.length > 0) {
      output += '\n' + colorize('## Elementi correlati', ANSI.bold + ANSI.yellow) + '\n\n';
      for (let i = 0; i < conceptList.length; i++) {
        const c = conceptList[i];
        if (!c) continue;

        const name = c.name || c.source || 'Concetto sconosciuto';
        let description = (c.description || '—').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
        // Truncate long descriptions to 120 chars
        if (description.length > 120) {
          description = description.slice(0, 117) + '...';
        }
        const source = c.source || '—';

        output += `${i + 1}. ${colorize(name, ANSI.bold)} — ${description}\n   - ${colorize('Source:', ANSI.dim)} ${colorize(source, ANSI.cyan)}\n\n`;
      }
    }
  } catch (err) {
    // Silent failure — concepts section omitted on error
  }

  // ── Documentation section ────────────────────────────────────────────
  try {
    if (docGroups.length > 0) {
      output += '\n' + colorize('## Documentazione correlata', ANSI.bold + ANSI.yellow) + '\n\n';
      for (const group of docGroups) {
        if (!group) continue;

        // GSD IDs: M001, S01, T02, etc.
        const ids = group.ids || group.id || group.sharedIds || [];
        const idsText = Array.isArray(ids) ? ids.join(', ') : String(ids);
        output += colorize('### GSD IDs:', ANSI.bold + ANSI.cyan) + ` ${idsText}\n\n`;

        // Doc paths with descriptions
        const docPaths = group.docPaths || group.sources || group.paths || [];
        const descriptions = group.descriptions || group.titles || [];

        if (Array.isArray(docPaths)) {
          for (let i = 0; i < docPaths.length; i++) {
            const path = docPaths[i] || '—';
            const desc = Array.isArray(descriptions) && descriptions[i]
              ? descriptions[i]
              : '';
            const entry = desc ? `${path} — ${desc}` : path;
            output += `- ${colorize(entry, ANSI.dim)}\n`;
          }
        } else if (docPaths) {
          output += `- ${docPaths}\n`;
        }

        output += '\n';
      }
    }
  } catch (err) {
    // Silent failure — docs section omitted on error
  }

  return output;
}

module.exports = {
  applyRecencyBoost,
  applySymbolBoost,
  applyBm25Boost,
  calculateCompositeScore,
  calculateLexicalSignal,
  trimResultsByTokenBudget,
  sortChunksByPosition,
  formatResultsForOutput,
  formatResultsForTable,
  formatConceptsSection,
  colorize,
  ANSI,
}
