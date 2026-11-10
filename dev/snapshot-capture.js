'use strict';

/*
 * dev/snapshot-capture.js — M003/S02 snapshot engine (S02-T1: capture/fingerprint/guardrail/copy cores).
 *
 * Why this exists: M003 measures dev tools on a SNAPSHOT of the real project
 * collection (D027/D031) instead of fixtures. This module is the reusable
 * capture/fingerprint/guardrail/copy engine S03's quality tool imports:
 *
 * Public interface (stable import contract — S03 imports these EXACTLY):
 *   captureCollection(client, collection)                    -> async { points, info }
 *   computeFingerprint(info, points)                        -> pure { pointsCount, idHash, configHash, fingerprint }
 *   evaluateGuardrail(pointsCount, minPoints = 2000)        -> pure { ok, minPoints, reason }
 *   copyPointsToDisposable(client, targetName, points, vectorsConfig, verifyCallback?) -> async (batched copy + finally-delete; S02-T2 adds the optional verify hook)
 *   formatFingerprintLine(fingerprintObj)                   -> pure printable '[snapshot] fingerprint ...' string
 *
 * Fingerprint contract (D031 / MEM069): this server's CollectionInfo exposes points_count
 * and config — NO created_at, so it is deliberately NOT part of the fingerprint. idHash
 * canonicalizes ids via BigInt(id).toString() sorted NUMERICALLY (the same id may arrive
 * as number or string across clients — canonical form makes the hash id-form-independent);
 * configHash is sha256 over JSON.stringify(info.config) with keys recursively sorted
 * (key insertion order must not change the hash).
 *
 * Client call-shape gotchas applied (MEM012 / MEM051): upsert REQUIRES the { points: [...] }
 * envelope (a bare array → "Invalid PointInsertOperations format"); the scroll loop mirrors
 * the shipped pagination loop at src/gsd-qdrant-template.js:769-789 (limit/offset/with_vector,
 * break when next_page_offset is null OR the page is empty). The source collection is READ-ONLY:
 * captureCollection never issues update/delete/upsert against it, and the copy path only writes
 * to the disposable target (zero mutation of the source).
 *
 * Guardrail: minPoints defaults to 2000 via an explicit ARGUMENT DEFAULT — the QDRANT_MIN_POINTS
 * env override is read by the CLI main (S02-T2) only, never inside this pure core, so unit tests
 * stay deterministic and env-free. Below-min is a deliberate exit-2 signal (distinct from errors),
 * which is why `reason` names BOTH numbers: the report line is machine-greppable.
 *
 * Failure modes (loud, never silent):
 *   - getCollection absent/malformed  -> "getCollection returned no usable CollectionInfo for 'X'"
 *   - scrolled count != declared      -> "snapshot incomplete: collected N != declared M"
 *   - non-numeric id                  -> BigInt(id) throws (surfaced verbatim — ids here are numeric uints)
 *   - verifyCallback throw           -> routes through the same finally cleanup (disposable still deleted); error bubbles after cleanup
 *   - copy batch upsert failure       -> error bubbles AFTER the finally-delete cleanup ran
 * No CLI work runs on import — the require.main === module guard at the bottom only
 * fires when this file IS the entrypoint (`node dev/snapshot-capture.js` from the project
 * root, zero arguments per D029); importers (S03, tests, demos) see only the five contract
 * exports. The CLI path is capture-only (getCollection + scroll — zero mutation of the live
 * collection). Exit-code contract downstream slices branch on:
 *   0 = guard passed, 1 = actionable error on stderr, 2 = DELIBERATE below-min guardrail
 *   (a planned outcome — the snapshot exists but cannot support a quality claim — distinct
 *   from errors so branches never mistake a connection failure for "collection too small").
 *
 * This is a dev-only module. Zero src/ or test/ changes; no shipped-surface logging touched.
 */

// The source-of-truth resolver from S01 — S02-T2's zero-argument CLI uses resolveProjectConfig;
// probeActualQuantization stays available to snapshot consumers (imported unmodified, per S01's contract).
const resolver = require('./mcp-config-resolver.js');
const { resolveProjectConfig, probeActualQuantization } = resolver;

const { QdrantClient } = require('@qdrant/js-client-rest');
const crypto = require('node:crypto');

// Page size for the scroll engine — mirrors the shipped loop shape (its limit was 200;
// 256 is the documented page ceiling, so fewer round-trips on a 287-point collection).
const SCROLL_PAGE_LIMIT = 256;

// Upsert batch size for the copy path (server-friendly chunk; the {points:[...]} envelope is MEM012).
const COPY_BATCH_SIZE = 64;

// Guardrail default — an ARGUMENT DEFAULT, never read from env here (the CLI main owns the override).
const DEFAULT_MIN_POINTS = 2000;

// ---------------------------------------------------------------------------
// Capture engine: CollectionInfo once + paged scroll with vectors. READ-ONLY on the
// source — getCollection + scroll ONLY, never update/delete/upsert.
// ---------------------------------------------------------------------------
async function captureCollection(client, collection) {
  if (!collection) throw new Error('captureCollection: collection name required');

  // One CollectionInfo call: config (for the fingerprint + copy mirror) and points_count
  // (the declared count the scroll must match — the completeness guard, D031's field).
  const info = await client.getCollection(collection);
  if (!info || !info.config || info.points_count == null) {
    throw new Error(`getCollection returned no usable CollectionInfo for '${collection}'`);
  }

  // Mirror of the shipped scroll loop (src/gsd-qdrant-template.js:769-789): offset-keyed
  // paging, terminate when next_page_offset is absent/null OR the page came back empty.
  const points = [];
  let offset = null;
  while (true) {
    const scrollResult = await client.scroll(collection, {
      limit: SCROLL_PAGE_LIMIT,
      offset,
      with_vector: true,
    });
    if (!scrollResult || !Array.isArray(scrollResult.points)) {
      throw new Error(`scroll returned no points array for '${collection}'`);
    }

    for (const point of scrollResult.points) {
      // Verbatim pass-through — ids, payloads, and NAMED-VECTOR objects ({"bge-m3-1024":[...]})
      // are copied as-is; nothing is re-embedded or reshaped.
      points.push({ id: point.id, payload: point.payload, vector: point.vector });
    }

    if (!scrollResult.next_page_offset || scrollResult.points.length === 0) break;
    offset = scrollResult.next_page_offset;
  }

  // Completeness guard: the DECLARED count is the contract — a shortfall means the snapshot
  // silently dropped points (server changed mid-scroll, or the mock/client lied).
  const declared = Number(info.points_count);
  if (points.length !== declared) {
    throw new Error(`snapshot incomplete: collected ${points.length} != declared ${declared}`);
  }

  return { points, info };
}

// ---------------------------------------------------------------------------
// Pure fingerprint cores. sha256 over canonical forms — order- and type-insensitive
// by construction (sort numerically; BigInt-normalize ids; recursive key sort before stringify).
// ---------------------------------------------------------------------------
function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// Recursive lexicographic key sort so JSON.stringify output is stable regardless of the
// key order the server happened to emit. Arrays keep order (JSON arrays are ordered data).
function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (typeof value === 'object' && value !== null) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

/**
 * Fingerprint = (points_count, sorted-canonical-id sha256, config-digest sha256).
 * @returns { pointsCount, idHash, configHash, fingerprint } where fingerprint is the
 * printable 'points=<n> ids=<hex> config=<hex>' string.
 */
function computeFingerprint(info, points) {
  const ids = points.map((p) => BigInt(p.id));
  ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); // numeric sort over BigInts
  const idHash = sha256Hex(ids.map((v) => v.toString()).join(','));

  const configHash = sha256Hex(JSON.stringify(sortKeysDeep(info.config)));

  const pointsCount = points.length;
  return {
    pointsCount,
    idHash,
    configHash,
    fingerprint: `points=${pointsCount} ids=${idHash} config=${configHash}`,
  };
}

// Printable single-line report fragment for the CLI/greppable contract.
function formatFingerprintLine(fingerprintObj) {
  return `[snapshot] fingerprint ${fingerprintObj.fingerprint}`;
}

// ---------------------------------------------------------------------------
// Pure guardrail. minPoints arrives via an explicit ARGUMENT DEFAULT; env reading
// belongs to the CLI main (S02-T2), never to this core. reason names BOTH numbers
// so the report line is greppable and self-explanaining.
// ---------------------------------------------------------------------------
function evaluateGuardrail(pointsCount, minPoints = DEFAULT_MIN_POINTS) {
  if (!Number.isFinite(Number(pointsCount)) || !Number.isFinite(Number(minPoints))) {
    throw new Error(`evaluateGuardrail: non-numeric inputs pointsCount=${pointsCount} minPoints=${minPoints}`);
  }
  const n = Number(pointsCount);
  const min = Number(minPoints);
  const ok = n >= min;
  const reason = ok
    ? `points=${n} >= min=${min} — snapshot large enough to support a quality claim`
    : `below-min: points=${n} < min=${min} — snapshot too small for any quality claim`;
  return { ok, minPoints: min, reason };
}

// ---------------------------------------------------------------------------
// Copy path: create the disposable target mirrored from info.config.params.vectors
// (proven live: {"bge-m3-1024":{"size":1024,"distance":"Cosine"}} accepted verbatim),
// upsert verbatim points in batches of 64 with the {points:[...]} envelope (MEM012),
// and ALWAYS delete the target in a finally block (zero residue on failure too).
// S02-T2 extension: an OPTIONAL verifyCallback(targetName) runs AFTER the last upsert
// batch and BEFORE the finally-delete — a failing verification throws INSIDE the try,
// so the finally cleanup still runs and the disposable never leaks. Omitting the
// callback keeps pre-extension behavior exactly (create, batched upserts, deleteCollection
// exactly once), so every pre-extension test passes unchanged.
// ---------------------------------------------------------------------------
async function copyPointsToDisposable(client, targetName, points, vectorsConfig, verifyCallback) {
  if (!targetName) throw new Error('copyPointsToDisposable: target name required');
  if (!vectorsConfig) throw new Error('copyPointsToDisposable: vectorsConfig required (mirror info.config.params.vectors)');

  let copied = 0;
  try {
    // vectors verbatim — no re-spec, no re-embedding: points keep their existing vectors.
    await client.createCollection(targetName, { vectors: vectorsConfig });
    for (let i = 0; i < points.length; i += COPY_BATCH_SIZE) {
      const batch = points.slice(i, i + COPY_BATCH_SIZE).map((p) => ({ id: p.id, payload: p.payload, vector: p.vector }));
      await client.upsert(targetName, { points: batch }); // envelope REQUIRED (MEM012)
      copied += batch.length;
    }
    if (verifyCallback) {
      // Optional verification seam (S02-T2): awaited AFTER the final batch, INSIDE the try,
      // so a throwing callback still routes through the finally cleanup below.
      await verifyCallback(targetName);
    }
  } finally {
    // Cleanup runs even when an upsert batch throws — the disposable never leaks.
    await client.deleteCollection(targetName);
  }
  return copied;
}

module.exports = {
  captureCollection,
  computeFingerprint,
  evaluateGuardrail,
  copyPointsToDisposable,
  formatFingerprintLine,
};

// ---------------------------------------------------------------------------
// CLI mode (S02-T2) — zero arguments per D029: run ONLY as
// `node dev/snapshot-capture.js` from the project root, so the resolver's cwd-relative
// .mcp.json read resolves THIS project. Capture-only path: getCollection + scroll on the
// resolved collection, never a write against it.
// Exit codes: 0 = guard passed | 1 = actionable error (stderr) | 2 = deliberate
// below-min guardrail. process.exitCode (not process.exit) so all buffered stdout
// report lines flush before the process ends.
// ---------------------------------------------------------------------------

// QDRANT_MIN_POINTS override is read HERE, at the CLI boundary — never inside the
// pure guardrail core. Refuses non-integers rather than silently parseInt-parsing
// them (parseInt('2000abc') === 2000 would quietly disagree with a garbage override):
// bad values fall back to the default with a loud, greppable warning line.
function readMinPointsFromEnvironment() {
  const raw = process.env.QDRANT_MIN_POINTS;
  if (raw === undefined) return DEFAULT_MIN_POINTS;
  const trimmed = String(raw).trim();
  if (/^-?\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  process.stdout.write(
    `[snapshot] WARN QDRANT_MIN_POINTS="${raw}" is not an integer` +
      ` — falling back to min=${DEFAULT_MIN_POINTS}\n`
  );
  return DEFAULT_MIN_POINTS;
}

async function cliMain() {
  try {
    const minPoints = readMinPointsFromEnvironment();
    const config = await resolveProjectConfig(); // ASYNC in the S01 resolver — must be awaited; shape is { url, collection, declared } (not collectionName/qdrantUrl)
    // Object form ONLY — `new QdrantClient(string)` is broken in v1.19 (MEM051-adjacent).
    const client = new QdrantClient({ url: config.url });

    // Capture + fingerprint only — the CLI path never mutates the live collection.
    const captured = await captureCollection(client, config.collection);
    const fingerprint = computeFingerprint(captured.info, captured.points);

    // Machine-greppable report lines, exactly the shape S03/S04 branch on:
    // [snapshot] collection= / points= / fingerprint points= ids= config= / guard= | GUARD+min=
    process.stdout.write(
      `[snapshot] collection=${config.collection}\n` +
        `[snapshot] points=${fingerprint.pointsCount}\n` +
        `${formatFingerprintLine(fingerprint)}\n`
    );

    const guard = evaluateGuardrail(fingerprint.pointsCount, minPoints);
    if (guard.ok) {
      process.stdout.write(`[snapshot] guard=pass min=${guard.minPoints}\n`);
      process.exitCode = 0;
    } else {
      // Below-min is a DELIBERATE outcome (exit 2), not an error (exit 1): the snapshot
      // exists, it just cannot support a quality claim. Line names BOTH numbers.
      process.stdout.write(
        `[snapshot] GUARD below-min: points=${fingerprint.pointsCount} < min=${guard.minPoints}\n`
      );
      process.exitCode = 2;
    }
  } catch (err) {
    // Actionable message on stderr; exit 1 stays distinct from the guardrail exit 2 so
    // downstream branches never mistake a connection failure for "collection too small".
    const message =
      err instanceof Error && err.message ? err.message : `unexpected CLI failure: ${String(err)}`;
    process.stderr.write(`[snapshot] ERROR: ${message}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  cliMain();
}
