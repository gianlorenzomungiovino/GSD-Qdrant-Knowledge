// Test-only module-resolution hook for the MCP integration e2e.
//
// HISTORY: the 2.4.1 stdio regression (QDRANT-KNOWLEDGE-2.4.1-STDIO-REPORT.md)
// came from src/gsd-qdrant-mcp/index.js resolving the template by package name
// FIRST and falling back to a non-existent ../index.js. The load block is now
// relative-first (`../gsd-qdrant-template.js`), so from a plain source checkout
// the hook is a no-op — the entry point resolves the template on its own.
//
// The hook is kept because it remains a faithful simulation of the installed-
// package environment for exotic layouts (bundlers, hoisted installs), where
// `require.resolve('gsd-qdrant-knowledge')` maps to the template module the CLI
// entry point loads (src/gsd-qdrant-template.js), and nothing else. It runs via
// --require before the server script and changes no assertions; it is used by
// test/chunk-adjacency-integration.test.js and the live MCP suites.
// Regression guard for the symlink-install shape: test/mcp-symlink-handshake-contract.test.js.
;(() => {
  const Module = require('module');
  const p = require('path');
  const target = p.resolve(p.join(__dirname, '..', '..', 'src', 'gsd-qdrant-template.js'));
  const original = Module._resolveFilename;
  Module._resolveFilename = (id, req, ...rest) => {
    if (id === 'gsd-qdrant-knowledge') return target;
    return original(id, req, ...rest);
  };
})();
