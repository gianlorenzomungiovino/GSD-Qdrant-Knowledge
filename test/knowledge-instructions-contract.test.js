#!/usr/bin/env node
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ensureKnowledgeInstructions, removeKnowledgeInstructions } = require('../src/knowledge-instructions');

const MARKER_START = '<!-- gsd-qdrant-knowledge:start -->';
const MARKER_END = '<!-- gsd-qdrant-knowledge:end -->';
const pkgVersion = require('../package.json').version;

function makeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-kb-inst-'));
  fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
  return dir;
}

const agentsPath = (dir) => path.join(dir, 'AGENTS.md');
const knowledgePath = (dir) => path.join(dir, '.gsd', 'KNOWLEDGE.md');

test('ensureKnowledgeInstructions writes the block into root AGENTS.md (not KNOWLEDGE.md)', () => {
  const dir = makeProject();
  const res = ensureKnowledgeInstructions({ cwd: dir });
  assert.strictEqual(res.knowledgeCreated, true);
  const content = fs.readFileSync(agentsPath(dir), 'utf8');
  assert.ok(content.includes(MARKER_START), 'AGENTS.md must have start marker');
  assert.ok(content.includes(MARKER_END), 'AGENTS.md must have end marker');
  assert.ok(content.includes('# GSD-QDRANT-TEMPLATE-VERSION:'), 'must carry version');
  assert.ok(!content.includes('## Cross-Project Knowledge Retrieval (Qdrant)'), 'no legacy unmarked heading');
});

test('ensureKnowledgeInstructions appends the block at the end, preserving user AGENTS.md conventions', () => {
  const dir = makeProject();
  fs.writeFileSync(agentsPath(dir), '# Project conventions\n\nRun `npm test` before shipping.\n', 'utf8');
  const res = ensureKnowledgeInstructions({ cwd: dir });
  assert.strictEqual(res.knowledgeCreated, true, 'block appended to existing AGENTS.md');
  const content = fs.readFileSync(agentsPath(dir), 'utf8');
  assert.ok(content.includes('Run `npm test` before shipping.'), 'user conventions preserved');
  assert.ok(content.indexOf(MARKER_START) > content.indexOf('Run `npm test`'), 'block appended after user content');
});

test('ensureKnowledgeInstructions REPAIRS a block that landed inside another marker block', () => {
  const dir = makeProject();
  // Simulate the fold bug: our block inserted INSIDE GitNexus markers.
  fs.writeFileSync(agentsPath(dir), `<!-- gitnexus:start -->
# GitNexus

## Rules

${MARKER_START}
# GSD-QDRANT-TEMPLATE-VERSION: ${pkgVersion}
GSD-Qdrant is installed.
${MARKER_END}

## Always Do

- MUST run impact
<!-- gitnexus:end -->
`, 'utf8');

  const res = ensureKnowledgeInstructions({ cwd: dir });
  assert.strictEqual(res.knowledgeUpdated, true, 'misplaced block repaired even when version matches');
  const content = fs.readFileSync(agentsPath(dir), 'utf8');
  const gitStart = content.indexOf('<!-- gitnexus:start -->');
  const gitEnd = content.indexOf('<!-- gitnexus:end -->');
  const qdrantStart = content.indexOf(MARKER_START);
  assert.ok(gitStart !== -1 && gitEnd !== -1, 'GitNexus markers preserved');
  assert.ok(content.includes('## Always Do'), 'GitNexus content preserved');
  assert.ok(qdrantStart > gitEnd, 'Qdrant block relocated outside GitNexus markers');
});

test('ensureKnowledgeInstructions MIGRATES a legacy block out of .gsd/KNOWLEDGE.md', () => {
  const dir = makeProject();
  // Older install wrote the marked block into the GSD-owned KNOWLEDGE.md.
  fs.writeFileSync(knowledgePath(dir), `# Project Knowledge\n\nGSD-owned content.\n\n${MARKER_START}\n# GSD-QDRANT-TEMPLATE-VERSION: ${pkgVersion}\nGSD-Qdrant is installed.\n${MARKER_END}\n`, 'utf8');

  const res = ensureKnowledgeInstructions({ cwd: dir });
  assert.strictEqual(res.knowledgeCreated, true, 'AGENTS.md created');
  assert.strictEqual(res.migrated, true, 'legacy KNOWLEDGE.md block removed');

  const agents = fs.readFileSync(agentsPath(dir), 'utf8');
  assert.ok(agents.includes(MARKER_START), 'block present in AGENTS.md');

  const knowledge = fs.readFileSync(knowledgePath(dir), 'utf8');
  assert.ok(knowledge.includes('GSD-owned content.'), 'GSD content preserved in KNOWLEDGE.md');
  assert.ok(!knowledge.includes(MARKER_START), 'legacy block removed from KNOWLEDGE.md');
});

test('ensureKnowledgeInstructions({force}) REPLACES the block instead of appending a duplicate', () => {
  const dir = makeProject();
  ensureKnowledgeInstructions({ cwd: dir });
  const res = ensureKnowledgeInstructions({ cwd: dir, force: true });
  assert.strictEqual(res.knowledgeUpdated, true, 'force re-install reports an update');
  const content = fs.readFileSync(agentsPath(dir), 'utf8');
  const starts = (content.match(/<!-- gsd-qdrant-knowledge:start -->/g) || []).length;
  const ends = (content.match(/<!-- gsd-qdrant-knowledge:end -->/g) || []).length;
  assert.strictEqual(starts, 1, 'exactly one start marker after force');
  assert.strictEqual(ends, 1, 'exactly one end marker after force');
});

test('version marker carries no stray brace from the {{VERSION}} placeholder', () => {
  const dir = makeProject();
  ensureKnowledgeInstructions({ cwd: dir });
  const content = fs.readFileSync(agentsPath(dir), 'utf8');
  const versionLine = content.split('\n').find((line) => line.startsWith('# GSD-QDRANT-TEMPLATE-VERSION:'));
  assert.ok(versionLine, 'version line present');
  assert.strictEqual(versionLine, `# GSD-QDRANT-TEMPLATE-VERSION: ${pkgVersion}`, 'marker is exactly version, no leaked braces');
});

test('removeKnowledgeInstructions removes the marked block from AGENTS.md and cleans legacy KNOWLEDGE.md', () => {
  const dir = makeProject();
  fs.writeFileSync(knowledgePath(dir), `# Project Knowledge\n\n${MARKER_START}\nGSD-Qdrant is installed.\n${MARKER_END}\n`, 'utf8');
  ensureKnowledgeInstructions({ cwd: dir });

  const res = removeKnowledgeInstructions({ cwd: dir });
  assert.strictEqual(res.knowledgeRemoved, true);
  assert.strictEqual(fs.existsSync(agentsPath(dir)), false, 'AGENTS.md empty -> deleted');
  // KNOWLEDGE.md was already migrated by ensure(); assert no marker remains.
  assert.ok(!fs.readFileSync(knowledgePath(dir), 'utf8').includes(MARKER_START), 'no marker left in KNOWLEDGE.md');
});

test('removeKnowledgeInstructions removes a LEGACY unmarked section and preserves other content', () => {
  const dir = makeProject();
  const legacy = `# Project Knowledge

Append-only register. Agents read this before every unit.
## Cross-Project Knowledge Retrieval (Qdrant)

GSD-Qdrant is installed. Use \`auto_retrieve\`.

### Notes
- MCP server configured in \`.mcp.json\` as \`gsd-qdrant\`

## Rules

| # | Scope | Rule | Why | Added |
|---|-------|------|-----|-------|
| 1 | project | keep output short | context cost | 2026-11-26 |
`;
  fs.writeFileSync(knowledgePath(dir), legacy, 'utf8');

  const res = removeKnowledgeInstructions({ cwd: dir });
  assert.strictEqual(res.legacyRemoved, true);
  const content = fs.readFileSync(knowledgePath(dir), 'utf8');
  assert.ok(content.includes('Append-only register'), 'intro preserved');
  assert.ok(content.includes('## Rules'), 'user rules preserved');
  assert.ok(content.includes('keep output short'), 'rule row preserved');
  assert.ok(!content.includes('Cross-Project Knowledge Retrieval'), 'legacy Qdrant section removed');
  assert.ok(!content.includes('auto_retrieve'), 'legacy instructions removed');
});
