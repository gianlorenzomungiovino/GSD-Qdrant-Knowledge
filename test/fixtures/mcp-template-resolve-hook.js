// Test-only module-resolution hook for the MCP integration e2e.
//
// src/gsd-qdrant-mcp/index.js loads the indexer template either through
// `require.resolve('gsd-qdrant-knowledge')` (the installed npm package, which is
// how the server actually runs via .mcp.json) or through a relative fallback
// that expects the package's index.js. Neither path exists when executing from
// a plain source checkout, so spawning the real MCP entry point would exit(1)
// before any request is served — independently of anything this slice builds.
//
// This hook simulates the installed-package environment faithfully: it maps the
// npm package name to the same template module the CLI entry point loads
// (src/gsd-qdrant-template.js), and nothing else. It runs via --require before
// the server script, changes no assertions, and is used only by
// test/chunk-adjacency-integration.test.js.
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
