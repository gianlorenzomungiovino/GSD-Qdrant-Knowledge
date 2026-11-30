'use strict';

/*
 * Test-only simulation hook for the M004/S02 BM25 degradation branch.
 *
 * Faithfully reproduces a server that predates full-text/BM25 support:
 *   1. Maps the installed npm package 'gsd-qdrant-knowledge' to the source
 *      template (same mapping as test/fixtures/mcp-template-resolve-hook.js) so the
 *      MCP entry point can load the indexer from a plain source checkout. Harmless
 *      for the CLI entry point (which loads the template by relative path).
 *   2. Forces QdrantClient.prototype.createPayloadIndex to THROW for the 'content'
 *      field. GSDKnowledgeSync.ensureFullTextIndex catches this and logs a skip, so
 *      the collection is created WITHOUT the BM25 full-text index on 'content'.
 *
 * Consequence at re-score time: the server-side text query (using:'content') fails,
 * bm25Rescore degrades to an empty map with {skipped:true,reason}, the entry points
 * log '[qdrant] bm25 re-score skipped: <reason>' and keep behaving exactly as before
 * the bump (bm25=0). This exercises the never-throw + observable-degradation contract
 * through the REAL CLI context / MCP auto_retrieve paths, never a silent skip.
 *
 * Used only by test/bm25-rescore-integration.test.js. No production behaviour is
 * altered; no assertion changes.
 */
;(() => {
  const Module = require('module');
  const p = require('path');

  // (1) installed-package resolution mapping for the MCP entry point.
  const target = p.resolve(p.join(__dirname, '..', '..', 'src', 'gsd-qdrant-template.js'));
  const original = Module._resolveFilename;
  Module._resolveFilename = (id, req, ...rest) => {
    if (id === 'gsd-qdrant-knowledge') return target;
    return original(id, req, ...rest);
  };

  // (2) simulate a server without BM25 payload-index support.
  const qdrant = require('@qdrant/js-client-rest');
  const proto = qdrant.QdrantClient.prototype;
  proto.createPayloadIndex = async function (collection_name, opts) {
    if (opts && opts.field_name === 'content') {
      throw new Error('full-text/BM25 payload index on "content" is not supported by this server build (simulated pre-1.20 degrade)');
    }
    return proto.createPayloadIndex.unpatched.apply(this, arguments);
  };
  proto.createPayloadIndex.unpatched = proto.createPayloadIndex;
})();
