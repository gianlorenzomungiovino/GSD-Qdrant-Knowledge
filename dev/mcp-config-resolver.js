'use strict';

/*
 * dev/mcp-config-resolver.js — M003/S01 source-of-truth resolver (S01-T1: pure core).
 *
 * Why this exists: M003 replaces the fixture-only evidence base with the REAL
 * project collection. For a dev tool, the source of truth is the project .mcp.json
 * (D027/D029/D030) — the same document the gsd-qdrant MCP server is launched from.
 * This module resolves QDRANT_URL, COLLECTION_NAME, and the DECLARED quantization
 * (QDRANT_QUANTIZATION + QDRANT_TURBO_BITS) from mcpServers["gsd-qdrant"].env.
 * It never silently defaults url/collection: a missing key is a loud, actionable
 * Error that names the exact missing item(s).
 *
 * Public interface (stable import contract — S02's snapshot-capture module imports
 * this unmodified):
 *   parseMcpConfig(jsonText)      -> { url, collection, declared: { mode, turboBits } }
 *   resolveProjectConfig()        -> same shape, read from ./.mcp.json at process.cwd()
 *
 * Declared-quantization semantics (mirrors the shipped template constructor):
 *   - declared.mode defaults to 'none' when QDRANT_QUANTIZATION is absent.
 *   - declared.turboBits defaults to 'bits8' ONLY when mode === 'turbo'; otherwise null.
 *   - The value is passed through verbatim (no whitelist here) so the dev report stays
 *     honest about what the config declares; validity is judged against ACTUAL truth, not
 *     rejected at parse time.
 *
 * This is a dev-only module. Zero src/ or test/ changes; no shipped-surface logging touched.
 *
 * Failure modes (loud, never silent):
 *   - invalid JSON        -> "invalid JSON: <parse reason>" (JSON.parse's own message)
 *   - gsd-qdrant absent   -> "mcpServers.gsd-qdrant block absent"
 *   - required key absent -> "missing required keys: <NAME>[, <NAME>...]"
 * resolveProjectConfig additionally surfaces a missing/unreadable .mcp.json from node:fs
 * (ENOENT etc.) as a thrown Error — the caller's report turns that into a nonzero exit.
 */

const { readFile } = require('fs').promises;
const { join, resolve: pathResolve } = require('path');

// The MCP-server block whose env is the source of truth. Fixed name, never guessed.
const MCP_SERVER_KEY = 'gsd-qdrant';

// Which config fields may be absent (and why), vs which are required.
const DEFAULT_MODE = 'none';
const DEFAULT_TURBO_BITS = 'bits8';

// ---------------------------------------------------------------------------
// Pure core: an .mcp.json document (as text) -> resolved config object.
// No fs, no network — testable against synthetic config strings.
// ---------------------------------------------------------------------------
function parseMcpConfig(jsonText) {
  let doc;
  try {
    doc = JSON.parse(jsonText);
  } catch (err) {
    // Surface the exact parse reason, never a bare "invalid JSON".
    throw new Error(`invalid JSON: ${err.message}`);
  }
  if (typeof doc !== 'object' || doc === null) {
    throw new Error('invalid JSON: document is not an object');
  }

  // Navigate mcpServers["gsd-qdrant"].env — a missing block is its own loud error,
  // distinct from a missing key inside an otherwise-present block.
  const servers = doc.mcpServers;
  if (typeof servers !== 'object' || servers === null) {
    throw new Error(`mcpServers.gsd-qdrant block absent`);
  }
  const block = servers[MCP_SERVER_KEY];
  if (typeof block !== 'object' || block === null) {
    throw new Error(`mcpServers.gsd-qdrant block absent`);
  }
  const env = block.env;
  if (typeof env !== 'object' || env === null) {
    throw new Error(`mcpServers.gsd-qdrant block absent (env missing)`);
  }

  const url = env.QDRANT_URL;
  const collection = env.COLLECTION_NAME;

  // Loud missing-key failure: enumerate EVERY absent required key in the message.
  const missing = [];
  if (url == null || url === '') missing.push('QDRANT_URL');
  if (collection == null || collection === '') missing.push('COLLECTION_NAME');
  if (missing.length > 0) {
    throw new Error(`missing required keys: ${missing.join(', ')}`);
  }

  // Declared quantization — the config's claim, not the server's truth.
  const mode = env.QDRANT_QUANTIZATION || DEFAULT_MODE;
  let turboBits = null;
  if (mode === 'turbo') {
    turboBits = env.QDRANT_TURBO_BITS || DEFAULT_TURBO_BITS;
  }

  return {
    url,
    collection,
    declared: { mode, turboBits },
  };
}

// ---------------------------------------------------------------------------
// Project entry point: read ./.mcp.json relative to process.cwd(), delegate to the
// pure core. Surfaces fs errors (ENOENT, etc.) loudly to the caller.
// ---------------------------------------------------------------------------
async function resolveProjectConfig(startDir) {
  const dir = startDir || process.cwd();
  const path = join(pathResolve(dir), '.mcp.json');
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    // Actionable: name the path that was attempted, then the fs reason.
    throw new Error(`cannot read project config at ${path}: ${err.message}`);
  }
  return parseMcpConfig(text);
}

module.exports = {
  parseMcpConfig,
  resolveProjectConfig,
  probeActualQuantization,
  formatQuantState,
  MCP_SERVER_KEY,
};

// ---------------------------------------------------------------------------
// Live probe + no-argument CLI demo (S01-T2)
// ---------------------------------------------------------------------------

const { QdrantClient } = require('@qdrant/js-client-rest');

/**
 * Read the ACTUAL quantization on the live collection, mirroring the shipped
 * template's read path: src/gsd-qdrant-template.js:194 client.getCollection(name)
 * and :217 existing?.config?.quantization_config?.turbo. Reading collection
 * INFO — not the createCollection body-placement issue from MEM058.
 *
 * Reference baseline for the quality/recall claim: the recall tables published by
 * Qdrant (the bits8 default sits close to float16; lower-bit variants are opt-in
 * there) are the external baseline this probe cites, while the ANN-vs-exact delta
 * is still measured internally against the brute-force baseline.
 *
 * @returns { quantized: boolean, turboBits: string|null }
 * @throws  collection absent → "collection 'X' does not exist on <url> — create/index it first"
 * @throws  connection/other failure → underlying error surfaced verbatim
 */
async function probeActualQuantization(url, collection) {
  if (!url) throw new Error('probeActualQuantization: url required');
  if (!collection) throw new Error('probeActualQuantization: collection required');

  const client = new QdrantClient({ url });
  let existing;
  try {
    existing = await client.getCollection(collection);
  } catch (err) {
    const status = err.status ?? err.statusCode ?? err.code;
    const msg = String(err.message || err);
    if (status === 404 || /404|not found|does not exist/i.test(msg)) {
      throw new Error(`collection '${collection}' does not exist on ${url} — create/index it first`);
    }
    throw new Error(`collection probe failed on ${url}: ${msg}`);
  }

  // js-client-rest may hand back an empty object/undefined instead of throwing.
  if (!existing || !existing.config) {
    throw new Error(`collection '${collection}' does not exist on ${url} — create/index it first`);
  }

  const turbo = existing.config.quantization_config?.turbo;
  return { quantized: Boolean(turbo), turboBits: turbo ? (turbo.bits || 'bits8') : null };
}

// Deterministic format shared by declared and actual sides: 'none' | 'turbo:bitsN'.
function formatQuantState(mode, turboBits) {
  if (!mode || mode === 'none') return 'none';
  return `${mode}:${turboBits || 'bits8'}`;
}

if (require.main === module) {
  (async () => {
    try {
      const resolved = await resolveProjectConfig();
      const declaredStr = formatQuantState(resolved.declared.mode, resolved.declared.turboBits);
      const actual = await probeActualQuantization(resolved.url, resolved.collection);
      const actualStr = actual.quantized
        ? formatQuantState('turbo', actual.turboBits)
        : 'none';

      process.stdout.write(`[resolve] url=${resolved.url}\n`);
      process.stdout.write(`[resolve] collection=${resolved.collection}\n`);
      process.stdout.write(`[resolve] declared=${declaredStr} (from .mcp.json)\n`);
      process.stdout.write(`[resolve] actual=${actualStr} (from collection info)\n`);
      if (declaredStr !== actualStr) {
        process.stdout.write(`[resolve] divergence: declared=${declaredStr} != actual=${actualStr} — collection info is the source of truth on the live server\n`);
      }
      process.stdout.write('\n');
    } catch (err) {
      process.stdout.write(`[resolve] FAILED: ${String(err.message || err)}\n`);
      process.exitCode = 1;
    }
  })();
}
