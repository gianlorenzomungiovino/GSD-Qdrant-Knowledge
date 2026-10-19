/**
 * Shared chunk-adjacency module: the one mechanism both entry points call to
 * grow a search hit to its neighboring chunks plus the file's head and tail.
 *
 * Why this shape: the indexer stores each file chunk as its own Qdrant point whose
 * numeric id is derived from (parentFileId, chunkIndex) via makeChunkPointId, and
 * every chunk payload carries parentId / chunkIndex / totalChunks. So the neighbors
 * of a hit are addressable directly — no filtered query, no scroll: compute the ids
 * and take them with ONE batched client.retrieve per query (decision MEM002/D001).
 * Head and tail are plain slices of the already-fetched chunk-0 / last-chunk records,
 * so expansion never costs a second fetch (D002).
 *
 * Degradation contract: expansion NEVER breaks retrieval. A missing expected point
 * yields fewer records and an 'expansion: partial' event; any client/network failure
 * yields the input results unchanged and an 'expansion: failed' event. The module
 * never throws and never prints — status reaches the user only through the optional
 * logger callback the caller injects (the CLI and MCP paths surface those events in
 * their own status channels).
 *
 * Zero-dependency style: node:crypto only. Consumes the @qdrant/js-client-rest v1.19
 * retrieve(collection, { ids, with_payload }) surface — returns Record[] ({id, payload},
 * no score), which this module mirrors as {id, score: null, payload} so downstream
 * sortChunksByPosition / formatResultsForOutput (src/re-ranking.js:229-260) accept it.
 */
// docs-status: STABLE — contract proven by fixture (test/chunk-adjacency-contract.test.js, M001-S01);
//                entry-point flat adapter expandFlatResults added additively in S04 (D014)

'use strict';

const crypto = require('node:crypto');

// ---------------------------------------------------------------------------
// Point-id rule — VERBATIM copy of the indexer's makeChunkPointId
// (src/gsd-qdrant-template.js:1273-1274; decision MEM011/D011: the rule is duplicated
// here rather than imported, because that method is a class instance method of
// GSDKnowledgeSync and importing it would mean instantiating the whole indexer).
// ---------------------------------------------------------------------------
function makeChunkPointId(parentFileId, chunkIndex) {
  const hash = crypto.createHash('md5').update(`${parentFileId}\x01${chunkIndex}`).digest('hex');
  return parseInt(hash.substring(0, 8), 16);
}

/**
 * A result is a chunk point when its payload carries the numeric chunk-coordinate triple.
 * Anything else (a file-level hit, a malformed record) is not expandable.
 */
function readChunkCoords(payload) {
  if (!payload) return null;
  const parentId = payload.parentId;
  const chunkIndex = payload.chunkIndex;
  const totalChunks = payload.totalChunks;
  if (!Number.isInteger(parentId) || !Number.isInteger(chunkIndex) || !Number.isInteger(totalChunks)) return null;
  if (chunkIndex < 0 || totalChunks < 1 || chunkIndex >= totalChunks) return null;
  return { parentId, chunkIndex, totalChunks };
}

/**
 * Line slice of a chunk's content: first `n` lines (from = 'head') or last `n` lines
 * (from = 'tail'). Pure local operation — no fetch (D002). Returns null when there is
 * nothing to slice, so callers can distinguish "no head available" from empty content.
 */
function sliceLines(content, n, from) {
  if (!content || typeof content !== 'string') return null;
  const lines = content.split('\n');
  if (n <= 0) return null;
  const out = from === 'tail' ? lines.slice(Math.max(lines.length - n, 0)) : lines.slice(0, n);
  return out.join('\n');
}

/**
 * Build the adjacency request list for ONE hit: the ids for chunk indices
 * [idx-radius .. idx+radius] union {0, totalChunks-1}, clamped into [0, totalChunks-1],
 * excluding the hit itself and duplicates. Ordered by distance from the hit (nearest
 * first, head before tail on ties) so a caller-supplied `limit` keeps the closest
 * context. Each entry carries the decoration metadata the caller will stamp on the
 * returned record (role, refIndex, signed distanceFromHit).
 */
function buildAdjacencyRequests(parentId, chunkIndex, totalChunks, radius = 3, limit = Infinity, fullWindow = false) {
  if (!Number.isInteger(parentId) || !Number.isInteger(chunkIndex) || !Number.isInteger(totalChunks)) return [];
  if (totalChunks < 1 || chunkIndex < 0 || chunkIndex >= totalChunks) return [];
  const safeRadius = fullWindow ? totalChunks : Math.max(0, Math.floor(Number(radius)));
  const indices = new Set();
  for (let i = chunkIndex - safeRadius; i <= chunkIndex + safeRadius; i += 1) {
    if (i >= 0 && i < totalChunks && i !== chunkIndex) indices.add(i);
  }
  // head and tail are wanted regardless of radius, unless they ARE the hit.
  if (chunkIndex !== 0) indices.add(0);
  if (chunkIndex !== totalChunks - 1) indices.add(totalChunks - 1);

  const ordered = [...indices].sort((a, b) => {
    const da = Math.abs(a - chunkIndex);
    const db = Math.abs(b - chunkIndex);
    if (da !== db) return da - db;
    return a - b; // nearer tie broken by index: head (0) before tail
  });

  const capped = Number.isFinite(limit) ? ordered.slice(0, Math.max(0, Math.floor(limit))) : ordered;
  return capped.map((index) => {
    // head/tail roles (and their 10-line slicing) exist ONLY for the forced
    // inclusions outside the radius window. A full-window request names every
    // chunk with its full content — role stays 'adjacency' for all of them.
    let role = 'adjacency';
    if (!fullWindow) {
      if (index === 0) role = 'head';
      else if (index === totalChunks - 1) role = 'tail';
    }
    return {
      id: makeChunkPointId(parentId, index),
      parentId,
      chunkIndex: index,
      totalChunks,
      role,
      refIndex: chunkIndex,
      distanceFromHit: index - chunkIndex,
    };
  });
}

/**
 * One-hit convenience wrapper: compute the ids, fetch them with a single retrieve,
 * and return { requested, records, missing } so the CALLER can decide how to report a
 * partial expansion. Never throws; a client failure returns records: [] and lists every
 * requested id as missing.
 */
async function getAdjacentChunks(client, collection, parentId, chunkIndex, totalChunks, radius = 3, limit = Infinity) {
  const requests = buildAdjacencyRequests(parentId, chunkIndex, totalChunks, radius, limit);
  const out = { requested: requests.map((r) => r.id), records: [], missing: [] };
  if (requests.length === 0) return out;
  const byId = new Map(requests.map((r) => [r.id, r]));

  let points;
  try {
    points = await client.retrieve(collection, { ids: [...byId.keys()], with_payload: true });
  } catch (err) {
    out.missing = [...byId.keys()];
    return out;
  }
  if (!Array.isArray(points)) {
    out.missing = [...byId.keys()];
    return out;
  }

  for (const point of points) {
    const request = byId.get(Number(point.id));
    if (!request) continue;
    out.records.push(toAdjacencyRecord(point, request));
  }
  const returned = new Set(out.records.map((rec) => rec.id));
  out.missing = [...byId.keys()].filter((id) => !returned.has(id));
  return out;
}

/**
 * Head/tail records for a file, sliced LOCALLY from records that were already fetched
 * (the batched retrieve, or any earlier fetch) — never a second network call (D002).
 * Pass the chunk-0 record as `chunk0Record` and the last-chunk record as `lastRecord`;
 * either may be null/undefined (point missing or never fetched) and that side is null.
 * Returns { head, tail } where each side is a {id, score: null, payload} record whose
 * payload.content is truncated to the first headLines / last tailLines lines and
 * decorated with role: 'head' | 'tail' plus the hit-relative markers (refIndex and
 * distanceFromHit when the hit chunk index is supplied).
 */
function getHeaderFooter(chunk0Record, lastRecord, headLines = 10, tailLines = 10, refIndex = null, distanceFromHit = null) {
  const build = (record, role, n, from) => {
    if (!record) return null;
    const payload = record.payload || {};
    const id = Number(record.id ?? makeChunkPointId(payload.parentId, from === 'head' ? 0 : Math.max(Number(payload.totalChunks) - 1, 0)));
    const content = sliceLines(payload.content, n, from);
    if (content === null) return null;
    const decorated = { ...payload };
    decorated.content = content;
    decorated._gsd_adjacency = true;
    decorated.role = role;
    if (Number.isInteger(refIndex)) decorated.refIndex = refIndex;
    if (Number.isInteger(distanceFromHit)) decorated.distanceFromHit = distanceFromHit;
    return { id, score: null, payload: decorated };
  };
  return {
    head: build(chunk0Record, 'head', headLines, 'head'),
    tail: build(lastRecord, 'tail', tailLines, 'tail'),
  };
}

/**
 * Record shape mirroring a Qdrant search hit: {id, score, payload}. Retrieved points
 * have no score, so score is null — sortChunksByPosition only reads payload fields,
 * and formatResultsForOutput defaults score to null, so the adjacency records are
 * indistinguishable from hits downstream.
 */
function toAdjacencyRecord(point, request) {
  const payload = { ...(point.payload || {}) };
  payload._gsd_adjacency = true;
  payload.role = request.role;
  payload.refIndex = request.refIndex;
  payload.distanceFromHit = request.distanceFromHit;
  return { id: Number(point.id), score: null, payload };
}

/**
 * Shared observability sink. The module NEVER prints; it only hands events to the
 * injected callback. Event shapes:
 *   { event: 'expansion: partial', collection, requested, returned, missingIds }
 *   { event: 'expansion: failed', collection, error }
 */
function logExpansion(logger, event) {
  if (typeof logger !== 'function') return;
  try {
    logger(event);
  } catch (err) {
    // A caller's logging bug must not break retrieval either.
  }
}

/**
 * Expand a result set with the neighbors of every chunk hit.
 *
 * options = { client, collection, radius?, headLines?, tailLines?, logger? }
 *   - ONE client.retrieve(collection, { ids, with_payload: true }) for the WHOLE batch,
 *     regardless of how many results are expandable (load profile: one round-trip per
 *     query, request size capped by radius and options.limit).
 *   - ids already present in results are never requested twice (dedup before fetch).
 *   - head/tail content is sliced from the same fetch, never re-fetched.
 *   - expected-but-missing ids → fewer records + 'expansion: partial' event.
 *   - any retrieve failure → the input results unchanged + 'expansion: failed' event.
 *   - non-chunk entries pass through untouched; the function never throws.
 *
 * Returns a NEW array: the original result entries (same object identity, unmodified)
 * followed by adjacency records {id, score: null, payload} decorated with
 * _gsd_adjacency / role / refIndex / distanceFromHit.
 */
async function expandChunks(results, options = {}) {
  const list = Array.isArray(results) ? results : [];
  const collection = options.collection;
  const fullFile = options.fullFileContext === true;
  const baseRadius = options.radius ?? 3;
  const headLines = options.headLines ?? 10;
  const tailLines = options.tailLines ?? 10;
  const perHitLimit = options.limit ?? Infinity;

  // 1. Collect the requested ids across ALL expandable results → one set.
  const byId = new Map();
  const presentIds = new Set();
  for (const entry of list) {
    if (!entry) continue;
    const id = Number(entry.id);
    if (Number.isInteger(id) && id >= 0) presentIds.add(id);
  }
  for (const entry of list) {
    if (!entry) continue;
    const coords = readChunkCoords(entry.payload);
    if (!coords) continue; // not a chunk → passes through untouched
    // fullFileContext widens the window to the WHOLE file (radius bounded by
    // totalChunks, all chunks full-content, no head/tail slicing); the default
    // ±3 window and its head/tail decoration are unchanged.
    for (const request of buildAdjacencyRequests(coords.parentId, coords.chunkIndex, coords.totalChunks, fullFile ? coords.totalChunks - 1 : baseRadius, perHitLimit, fullFile)) {
      if (byId.has(request.id) || presentIds.has(request.id)) continue; // dedup against results and each other
      byId.set(request.id, request);
    }
  }

  if (byId.size === 0) return [...list]; // nothing expandable: no fetch at all

  // 2. ONE batched retrieve; any failure degrades to the input results.
  let points;
  try {
    if (!options.client || !collection) throw new Error('expansion requires options.client and options.collection');
    points = await options.client.retrieve(collection, { ids: [...byId.keys()], with_payload: true });
  } catch (err) {
    logExpansion(options.logger, {
      event: 'expansion: failed',
      collection,
      requested: byId.size,
      error: err && err.message ? String(err.message) : String(err),
    });
    return list;
  }
  if (!Array.isArray(points)) {
    logExpansion(options.logger, {
      event: 'expansion: failed',
      collection,
      requested: byId.size,
      error: 'retrieve did not return a list of records',
    });
    return list;
  }

  // 3. Map returned points to hit-shaped records; head/tail content sliced locally.
  const records = [];
  const returned = new Set();
  for (const point of Array.isArray(points) ? points : []) {
    const request = byId.get(Number(point.id));
    if (!request) continue; // a point we did not ask for is ignored
    if (request.role === 'head') {
      const content = sliceLines((point.payload || {}).content, headLines, 'head');
      if (content === null) continue; // fetched but content unusable → drop the head record
      const rec = toAdjacencyRecord(point, request);
      rec.payload.content = content;
      records.push(rec);
    } else if (request.role === 'tail') {
      const content = sliceLines((point.payload || {}).content, tailLines, 'tail');
      if (content === null) continue;
      const rec = toAdjacencyRecord(point, request);
      rec.payload.content = content;
      records.push(rec);
    } else {
      records.push(toAdjacencyRecord(point, request));
    }
    returned.add(Number(point.id));
  }

  // 4. Expected-but-missing → observable partial, never fatal.
  const missingIds = [...byId.keys()].filter((id) => !returned.has(id));
  if (missingIds.length > 0) {
    logExpansion(options.logger, {
      event: 'expansion: partial',
      collection,
      requested: byId.size,
      returned: returned.size,
      missingIds,
    });
  }

  return [...list, ...records];
}

/**
 * Flat-record adapter for the entry points (cli.js runContext, MCP auto_retrieve).
 * Those paths hand out flat payload-spread records ({source, content, chunkIndex,
 * ...} spread onto the record; cli.js's map loses the point id) while expandChunks
 * consumes {id, score, payload}. This is the ONLY new call-site logic added by S04
 * (decision D014: additive export, zero duplication): wrap → exactly ONE expandChunks
 * call over the whole wrapped list (batch contract preserved) → unwrap the returned
 * adjacency records back to flat shape {...rec.payload, score: rec.score}. Only
 * entries with entry.type === 'code' are wrapped/expanded — docs pass through
 * untouched. Adjacency is deduped against already-present flat entries by
 * (parentId, chunkIndex), because flat records have no point id. Presentation:
 * found entries keep original order AND object identity; each hit's adjacency
 * block follows immediately after it, ordered prev-ascending chunkIndex, then
 * next-ascending, then role head, then role tail. Never throws (module contract).
 *
 * Fill priority (D016 companion to D015): every emitted adjacency record carries
 * `_adjacency_priority` = how many found hits landed on that hit's file. The
 * budget arbiter trims adjacency of lower-priority files FIRST, so the file the
 * query is actually about (the majority subject) keeps its interior longest.
 */
function flatChunkKey(record) {
  if (!record || !Number.isInteger(record.parentId) || !Number.isInteger(record.chunkIndex)) return null;
  return `${record.parentId}\u0001${record.chunkIndex}`;
}

async function expandFlatResults(list, options = {}) {
  if (!Array.isArray(list)) return [];
  if (list.length === 0) return [];

  // Wrap: only type === 'code' entries become {id, score, payload}; everything
  // else (docs, non-chunk records) passes through untouched and unexpanded.
  const wrapped = new Array(list.length);
  const originalByWrapper = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (entry && entry.type === 'code') {
      const wrapper = { id: entry.id ?? null, score: entry.score, payload: entry };
      originalByWrapper.set(wrapper, entry);
      wrapped[i] = wrapper;
    } else {
      wrapped[i] = entry;
    }
  }

  // Exactly ONE expandChunks call over the WHOLE wrapped list — batch contract
  // (one client.retrieve per query) stays in the shared module, not here.
  let expanded;
  try {
    expanded = await expandChunks(wrapped, options);
  } catch (err) {
    return [...list]; // module contract: never throw
  }
  if (!Array.isArray(expanded)) return [...list];

  // Bucket adjacency records by the hit that requested them (parentId|refIndex).
  const adjacencyByHit = new Map();
  for (const record of expanded) {
    const payload = record && record.payload;
    if (!payload || payload._gsd_adjacency !== true) continue;
    if (!Number.isInteger(payload.parentId) || !Number.isInteger(payload.refIndex)) continue;
    const hitKey = `${payload.parentId}\u0001${payload.refIndex}`;
    const bucket = adjacencyByHit.get(hitKey);
    if (bucket) bucket.push(record);
    else adjacencyByHit.set(hitKey, [record]);
  }

  // Chunks already present as flat entries must not reappear as adjacency; flat
  // records lost their point id, so identity here is (parentId, chunkIndex).
  const emitted = new Set();
  // Found-hit count per file = the subject's majority signal for the arbiter.
  const foundPerParent = new Map();
  for (const entry of list) {
    const key = flatChunkKey(entry);
    if (key) emitted.add(key);
    if (entry && entry.type === 'code' && Number.isInteger(entry.parentId)) {
      foundPerParent.set(entry.parentId, (foundPerParent.get(entry.parentId) || 0) + 1);
    }
  }

  // Presentation: walk the ORIGINAL order, keep object identity for found entries,
  // and insert each hit's adjacency block right after it (prev asc, next asc,
  // head, tail). Adjacency is unwrapped back to the flat payload-spread shape.
  const out = [];
  for (const item of wrapped) {
    const entry = originalByWrapper.has(item) ? originalByWrapper.get(item) : item;
    out.push(entry);
    if (!entry || entry.type !== 'code') continue;
    if (!Number.isInteger(entry.parentId) || !Number.isInteger(entry.chunkIndex) || !Number.isInteger(entry.totalChunks)) continue;
    const bucket = adjacencyByHit.get(`${entry.parentId}\u0001${entry.chunkIndex}`) || [];
    const prev = [];
    const next = [];
    const heads = [];
    const tails = [];
    for (const rec of bucket) {
      const role = rec.payload.role;
      if (role === 'head') heads.push(rec);
      else if (role === 'tail') tails.push(rec);
      else if (Number(rec.payload.distanceFromHit) < 0) prev.push(rec);
      else next.push(rec);
    }
    const byChunkIndexAsc = (a, b) => a.payload.chunkIndex - b.payload.chunkIndex;
    prev.sort(byChunkIndexAsc);
    next.sort(byChunkIndexAsc);
    for (const rec of [...prev, ...next, ...heads, ...tails]) {
      const key = `${rec.payload.parentId}\u0001${rec.payload.chunkIndex}`;
      if (emitted.has(key)) continue; // already a found entry, or already-emitted adjacency
      emitted.add(key);
      out.push({
        ...rec.payload,
        score: rec.score,
        _adjacency_priority: foundPerParent.get(entry.parentId) || 1,
      }); // role/_gsd_adjacency markers already in payload
    }
  }
  return out;
}

const exports_ = {
  expandChunks,
  expandFlatResults,
  getAdjacentChunks,
  buildAdjacencyRequests,
  getHeaderFooter,
  makeChunkPointId,
};

module.exports = exports_;
