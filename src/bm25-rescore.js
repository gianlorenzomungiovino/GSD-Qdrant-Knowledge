'use strict';

/**
 * Server-side BM25 re-score of already-fetched retrieval candidates.
 *
 * Given the candidate ids that a dense/vector search already returned, re-score
 * them against the collection's full-text BM25 index (the `content` payload field
 * created with `scoring: bm25` in M004/S01) and return a bounded [0,1] contribution
 * per id. The contribution is *monotonic-additive*: the local composite score stays
 * the final arbiter (D035), and BM25 only ever ADDS to it — never subtracts.
 *
 * This helper is NEVER-throw: if the full-text index is absent, the text query
 * fails, or the server errors, we catch and return an empty Map with a diagnostic
 * `{ skipped: true, reason }` and notify via the injected `logger(event)`. Callers
 * then behave exactly as before the bump (bm25 = 0), so thresholds/budgets/arbiter
 * are unchanged and no useful results are ever lost.
 *
 * Verified against `@qdrant/js-client-rest` 1.20.0 d.ts:
 *   client.query(collection, {
 *     query: { text: <queryText> },        // TextQuery (TextInterface = string)
 *     using: 'content',                   // payload field carrying the bm25 text index
 *     filter: { must: [{ has_id: ids }] }, // HasIdCondition
 *     limit,
 *     with_payload: true,
 *   }) -> Promise<{ points: ScoredPoint[] }> ; ScoredPoint = { id, score, ... }
 *
 * @param {object} client            Qdrant client (QdrantClient instance)
 * @param {string} collectionName    Collection to query
 * @param {Array} candidateIds       Candidate point ids to re-score (ExtendedPointId[])
 * @param {string} queryText         Query text tokenized by the field's text index
 * @param {object} [options]
 * @param {(event: object) => void} [options.logger]  Injected logger; called on skip events
 * @param {number} [options.limit]   Max points to re-score (default candidateIds.length)
 * @returns {Promise<{ map: Map<string|number, number>, reScored: number, skipped: boolean, reason?: string }>}
 *   `map` maps id -> bounded normalized BM25 contribution in [0, 1].
 */
async function bm25Rescore(client, collectionName, candidateIds, queryText, options = {}) {
  const logger = typeof options.logger === 'function' ? options.logger : null;
  const ids = Array.isArray(candidateIds) ? candidateIds.filter((id) => id != null) : [];

  // No candidates and no query text: nothing to do — empty map, not a failure.
  if (ids.length === 0 || !queryText || typeof queryText !== 'string') {
    return { map: new Map(), reScored: 0, skipped: false };
  }

  const limit = typeof options.limit === 'number' ? options.limit : ids.length;

  let points;
  try {
    const res = await client.query(collectionName, {
      query: { text: queryText },
      using: 'content',
      filter: { must: [{ has_id: ids }] },
      limit,
      with_payload: true,
    });
    points = res && Array.isArray(res.points) ? res.points : [];
  } catch (err) {
    // NEVER-throw: missing full-text index / text query failure / server error.
    const reason = (err && err.message) ? String(err.message) : 'unknown error';
    if (logger) {
      try { logger({ kind: 'skipped', reScored: 0, skipped: true, reason }); } catch (_) { /* logger best-effort */ }
    }
    return { map: new Map(), reScored: 0, skipped: true, reason };
  }

  // Collect raw BM25 scores per id. Raw scores may exceed 1.
  const raw = new Map();
  let maxRaw = 0;
  for (const p of points) {
    if (!p || p.id == null || typeof p.score !== 'number') continue;
    const s = Number.isFinite(p.score) ? p.score : 0;
    raw.set(p.id, s);
    if (s > maxRaw) maxRaw = s;
  }

  // Normalize to a bounded [0,1] contribution by dividing by the max raw score
  // among the re-scored candidates (0 when none). Empty map when nothing re-scored.
  const map = new Map();
  if (maxRaw > 0) {
    for (const [id, s] of raw) {
      map.set(id, Math.max(0, Math.min(1, s / maxRaw)));
    }
  }

  const reScored = map.size;
  return { map, reScored, skipped: false };
}

/**
 * Autonomous BM25 lexical retrieval (hybrid union), gated by lexical intent.
 *
 * Unlike `bm25Rescore` (which re-scores only already-fetched dense candidates via
 * `filter: { must: [{ has_id: ids }] }`), this runs the text query WITHOUT a has_id
 * filter so identifier-bearing chunks the dense embedding missed can ENTER the pool.
 * Returns points with payload + a bounded [0,1] normalized BM25 contribution.
 * NEVER-throw: same degrade semantics as bm25Rescore.
 *
 * @param {object} client
 * @param {string} collectionName
 * @param {string} queryText
 * @param {number} [limit]   Max lexical points to add (default 3 — keeps context lean)
 * @param {object} [options]
 * @param {(event: object) => void} [options.logger]
 * @returns {Promise<{ points: Array<{id, payload, norm}>, map: Map, skipped: boolean, reason?: string }>}
 */
async function bm25LexicalSearch(client, collectionName, queryText, limit = 3, options = {}) {
  const logger = typeof options.logger === 'function' ? options.logger : null;
  const empty = { points: [], map: new Map(), skipped: false };
  if (!queryText || typeof queryText !== 'string') return empty;

  let points;
  try {
    const res = await client.query(collectionName, {
      query: { text: queryText },
      using: 'content',
      limit,
      with_payload: true,
    });
    points = res && Array.isArray(res.points) ? res.points : [];
  } catch (err) {
    const reason = (err && err.message) ? String(err.message) : 'unknown error';
    if (logger) {
      try { logger({ kind: 'lexical-skipped', added: 0, skipped: true, reason }); } catch (_) {}
    }
    return { points: [], map: new Map(), skipped: true, reason };
  }

  const raw = [];
  let maxRaw = 0;
  for (const p of points) {
    if (!p || p.id == null || typeof p.score !== 'number') continue;
    const s = Number.isFinite(p.score) ? p.score : 0;
    raw.push({ id: p.id, payload: p.payload, score: s });
    if (s > maxRaw) maxRaw = s;
  }

  const map = new Map();
  const out = [];
  if (maxRaw > 0) {
    for (const r of raw) {
      const norm = Math.max(0, Math.min(1, r.score / maxRaw));
      map.set(r.id, norm);
      out.push({ id: r.id, payload: r.payload, norm });
    }
  }
  return { points: out, map, skipped: false };
}

module.exports = { bm25Rescore, bm25LexicalSearch };
