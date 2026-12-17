'use strict';

/*
 * M001-S06 anti-drift guard: docs-vs-code consistency contract.
 *
 * Why this exists: README/SETUP/CHANGELOG were rewritten per-section against
 * real code behavior (S06-T1..T3, D009). Prose drifts silently from source, so
 * this is the mechanical companion of S05's registry-vs-dispatchers check
 * (test/help-catalog-contract.test.js): every documented budget, default, and
 * command must agree with the CURRENT src/*.js constants. If docs drift, this
 * test goes red.
 *
 * Run: node --test test/docs-consistency.test.js
 *
 * Note: this test reads REPO TEXT ONLY — node:fs + node:path, no Qdrant, no
 * network, no collections involved (unlike the fixture tests in test/).
 *
 * Scope note: CHANGELOG history entries legitimately quote OLD values (e.g.
 * an old entry saying "token budget raddoppiato a 8000" for a previous
 * release). Anti-drift guards describe CURRENT behavior, so the 8000 / '800
 * chars' ban is applied to the M001 unreleased block (the current-behavior
 * region) and to the whole of README/SETUP (which document current behavior).
 */

const nodeTest = require('node:test');
const assert = require('node:assert');
// local notMatch helper (assert.notMatch / assert.not are not relied on here)
function notMatch(subject, re, msg) {
  assert.ok(!re.test(subject), msg);
}

const fs = require('node:fs');
const path = require('node:path');

// All reads are relative to the project root (node --test runs cwd = root).
function readRepo(relPath) {
  return fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
}

const README = readRepo('README.md');
const SETUP = readRepo('SETUP.md');
const CHANGELOG = readRepo('CHANGELOG.md');
const CLI_SRC = readRepo('src/cli.js');
const RERANK_SRC = readRepo('src/re-ranking.js');
const CONFIG_REF = readRepo('CONFIG-REFERENCE.txt');

// ---------------------------------------------------------------------------
// --- describe('budgets-code-docs');
nodeTest.test('code side: 4000 default in re-ranking and 4000 call in cli', (t) => {
  // re-ranking.js must carry the 4000-token default budget (single arbiter).
  assert.match(RERANK_SRC, /maxTokens[^=\n]*:[^\n]*4000|maxTokens\s*=\s*[^;\n]*4000/s,
    'src/re-ranking.js must contain the 4000 default token budget');

  // cli.js must invoke formatResultsForOutput with maxTokens: 4000.
  const lines = CLI_SRC.split(/\r?\n/);
  const hasBudgetedCall = lines.some((line) => /formatResultsForOutput\s*\(/.test(line) && /maxTokens:\s*4000/.test(line));
  assert.ok(hasBudgetedCall, 'src/cli.js must call formatResultsForOutput with maxTokens: 4000');
});

nodeTest.test('docs side: no stale 8000 / 800 chars claims; README carries 4000/2000', (t) => {
  notMatch(README, /8000/, 'README must not mention 8000');
  notMatch(README, /800 chars/i, 'README must not mention 800 chars');
  notMatch(SETUP, /8000/, 'SETUP must not mention 8000');
  notMatch(SETUP, /800 chars/i, 'SETUP must not mention 800 chars');

  // CHANGELOG: the current-release section is the only region describing present-day behavior.
  const currentSection = extractCurrentVersionSection(CHANGELOG);
  assert.ok(currentSection !== null, 'CHANGELOG must contain a current "## <semver>" release section');
  const stale = currentStaleBehaviorClaims(currentSection);
  assert.ok(stale.length === 0,
    `the current CHANGELOG section must not claim stale behavior (${stale.join(', ') || 'none'})`);

  // README must state the current code/docs budget pair.
  assert.match(README, /4000/, 'README must document the 4000 code budget');
  assert.match(README, /2000/, 'README must document the 2000 docs budget');
});

// ---------------------------------------------------------------------------
// --- describe('chunk-overlap-semantics');
nodeTest.test('cli.js chunk-overlap default is 0', (t) => {
  const lines = CLI_SRC.split(/\r?\n/);
  const flagLine = lines.find((line) => /cliArgs\['chunk-overlap'\]/.test(line));
  assert.ok(flagLine, 'src/cli.js must read the chunk-overlap CLI arg');
  assert.match(flagLine, /chunk-overlap.*'0'/, "chunk-overlap default fallback must be '0'");
});

nodeTest.test('README and SETUP each document a --chunk-overlap row with default 0', (t) => {
  for (const [docName, doc] of [['README.md', README], ['SETUP.md', SETUP]]) {
    const docLines = doc.split(/\r?\n/);
    const overlapRows = docLines.filter((line) => /chunk-overlap/i.test(line));
    assert.ok(overlapRows.length > 0, `${docName} must document --chunk-overlap`);
    // line-scoped: a chunk-overlap TABLE/row entry must carry a 0 default
    // (backticked `0` cell or "default 0"/"defaults to `0`"), not a bare digit anywhere.
    const zeroDefault = overlapRows.some((line) => /`0`|defaults?[^\n]*\b0\b|\|\s*`?0`?\s*\|/.test(line))
      || docLines.some((line, i) => /chunk-overlap/i.test(line)
        && docLines.slice(Math.max(0, i - 3), i + 4).some((near) => /default[^\n]*\b0\b|defaults to `0`/.test(near)));
    assert.ok(zeroDefault, `${docName} must show --chunk-overlap default 0 near the flag entry`);

    // no stale "default 200" / `200` default survives NEXT TO a chunk-overlap row
    for (let i = 0; i < docLines.length; i++) {
      if (!/chunk-overlap/i.test(docLines[i])) continue;
      const window = docLines.slice(Math.max(0, i - 2), Math.min(docLines.length, i + 3));
      const stale = window.some((line) => /default\s*200|`200`/.test(line));
      assert.ok(!stale, `${docName}: no 200 default may survive next to a chunk-overlap row (line ${i + 1})`);
    }
  }
});

// ---------------------------------------------------------------------------
// --- describe('command-coverage');
nodeTest.test('COMMAND_REGISTRY drives exactly the seven documented commands', (t) => {
  const start = CLI_SRC.indexOf('const COMMAND_REGISTRY');
  assert.ok(start >= 0, 'src/cli.js must define COMMAND_REGISTRY');
  // bounded slice: registry literal runs until the closing "]\n" before printHelpCatalog
  const end = CLI_SRC.indexOf('function printHelpCatalog', start);
  assert.ok(end > start, 'COMMAND_REGISTRY slice boundary must resolve');
  const registrySrc = CLI_SRC.slice(start, end);

  const found = [...registrySrc.matchAll(/\bcmd:\s*'([a-z-]+)'/g)].map((m) => m[1]);
  assert.deepEqual(found, ['setup', 'migrate', 'uninstall', 'sync', 'context', 'status', 'delete'],
    'COMMAND_REGISTRY must list exactly the 7 commands (setup/migrate/uninstall/sync/context/status/delete)');

  for (const cmd of found) {
    // docs may document a command bare, backticked, or as "gsd-qdrant-knowledge <cmd>"
    const wordRe = new RegExp('(^|[^\\w-])' + cmd + '($|[^\\w-])', 'm');
    const documented = wordRe.test(README) || wordRe.test(SETUP);
    assert.ok(documented, `${cmd} must be documented in README or SETUP`);
  }

  assert.match(SETUP, /--help/, 'SETUP.md must document a --help entry');
});

// ---------------------------------------------------------------------------
// --- describe('pipeline-step');
nodeTest.test('README retrieval pipeline mentions chunk adjacency', (t) => {
  const idx = searchPipelineSectionIndex(README);
  assert.ok(idx >= 0, 'README must contain a retrieval pipeline section');
  assert.match(README.slice(idx), /chunk adjacency/i,
    'the retrieval-pipeline section must contain the literal phrase "chunk adjacency"');
});

nodeTest.test('SETUP notes disposable gsd_test_ test collections', (t) => {
  assert.match(SETUP, /gsd_test_/, 'SETUP.md must document the gsd_test_* test collections');
});

// ---------------------------------------------------------------------------
// --- describe('diagram-connected');
nodeTest.test('README flow banner is present near the top and consistent with the banner assets', (t) => {
  const banner = README.match(/!\[[^\]]*\]\(docs\/social-banner\.png\)/);
  assert.ok(banner, 'README must embed the social flow banner (docs/social-banner.png)');
  assert.ok(banner.index < 1500, 'the banner must appear near the top of the README');

  // the referenced asset must exist on disk, or the README renders a broken image
  assert.ok(fs.existsSync(path.join(process.cwd(), 'docs/social-banner.png')),
    'docs/social-banner.png must exist on disk');
  assert.ok(fs.existsSync(path.join(process.cwd(), 'docs/social-banner.svg')),
    'docs/social-banner.svg must exist on disk (source of truth for the banner flow)');

  // anti-drift: the alt text must describe the same pipeline stages as before
  assert.match(banner[0], /sources/i, 'banner alt text must name the sources stage');
  assert.match(banner[0], /Qdrant collection/i, 'banner alt text must name the Qdrant collection stage');
  assert.match(banner[0], /agent context/i, 'banner alt text must name the agent-context stage');

  // anti-drift: the banner artwork itself must still depict the flow stages
  const svgText = readRepo('docs/social-banner.svg').replace(/<[^>]+>/g, ' ');
  assert.match(svgText, /Qdrant/i, 'the banner SVG must still depict the Qdrant stage');
  assert.match(svgText, /delta-sync/i, 'the banner SVG must still depict the sync stage');
  assert.match(svgText, /agent/i, 'the banner SVG must still depict the agent-context stage');
});

// ---------------------------------------------------------------------------
// --- describe('changelog-folded');
nodeTest.test('release work is documented per release, not as a GSD diary entry', (t) => {
  assert.match(CHANGELOG, /^## 2\.4\.0/m, 'CHANGELOG must keep the "## 2.4.0" heading');

  const current = extractCurrentVersionSection(CHANGELOG);
  assert.ok(current !== null, 'CHANGELOG must contain a current release section');
  assert.ok(!/milestone|M0\d{2}/i.test(current),
    'the current release section must not reference GSD milestones or internal slice/task ids - a changelog describes releases, not the build process');

  // The chunk-splitter/chunk-expander work and the 4000 budget shipped in the
  // 2.4.0 release; later patch sections must not re-anchor those history claims,
  // so they are asserted against the explicit "## 2.4.0" section body.
  const section240 = extractVersionSection(CHANGELOG, '2.4.0');
  assert.ok(section240 !== null, 'CHANGELOG must contain the "## 2.4.0" section body');
  assert.match(section240, /chunk-splitter\.js|chunk-expander\.js/,
    'the 2.4.0 release section must name the modules that release shipped');
  assert.match(section240, /4000/, 'the 2.4.0 release section must state the shipped code budget');

  const heading240 = lineIndexOf(CHANGELOG, /^## 2\.4\.0/m);
  const moduleMention = lineIndexOf(section240, /chunk-splitter\.js|chunk-expander\.js/);
  const moduleLine = heading240 + moduleMention - 1;
  const two38 = lineIndexOf(CHANGELOG, /^## 2\.3\.8/m);
  assert.ok(two38 >= 0, 'CHANGELOG must keep the "## 2.3.8" heading after 2.4.0');
  assert.ok(moduleLine < two38,
    'the 2.4.0 release work must appear before the 2.3.8 heading (folded into 2.4.0, not a new version)');
});

// ---------------------------------------------------------------------------
// --- describe('current-behavior'); (S03-T4)
// Anchor the docs to the CURRENT shipped behavior: Qdrant 1.20 support + bits8 default,
// obsolete extreme TurboQuant bits (bits1 / bits1_5 / bits2) gone from the shipped docs,
// and the current CHANGELOG region (the current section, e.g. ## 2.4.1) no longer presents
// the Qdrant 1.19 migration as present behavior (historically allowed in ## 2.3.8 and earlier sections).
// Substring assertions (not grep -c) so the guard reads intent directly.
// ---------------------------------------------------------------------------
nodeTest.test('current behavior anchors docs to Qdrant 1.20 + bits8 default; obsolete bits values absent', (t) => {
  // README & SETUP must document the current bits8 default and Qdrant 1.20 support.
  assert.match(README, /bits8/, 'README must document the bits8 default');
  assert.match(SETUP, /bits8/, 'SETUP must document the bits8 default');
  assert.match(README, /1\.20/, 'README must document Qdrant 1.20 support');
  assert.match(SETUP, /1\.20/, 'SETUP must document Qdrant 1.20 support');

  // Current docs must not reference the obsolete extreme-bit TurboQuant values.
  // Absence of the substring 'bits1' also implies absence of 'bits1_5'; 'bits2' guards bits2.
  for (const [name, doc] of [['README.md', README], ['SETUP.md', SETUP], ['CONFIG-REFERENCE.txt', CONFIG_REF]]) {
    notMatch(doc, /bits1/, `${name} must not reference the obsolete bits1 value`);
    notMatch(doc, /bits2/, `${name} must not reference the obsolete bits2 value`);
  }

  // Current CHANGELOG section must not present the Qdrant 1.19 migration as present behavior.
  const current = extractCurrentVersionSection(CHANGELOG);
  assert.ok(current !== null, 'CHANGELOG must contain a current release section');
  notMatch(current, /Qdrant 1\.19/, 'the current CHANGELOG section must not describe the Qdrant 1.19 migration as present behavior');
  assert.match(current, /1\.20/, 'the current CHANGELOG section must describe Qdrant 1.20 support');
});

// ---------------------------------------------------------------------------
// helpers (declared as function hoisting so subtests above can use them)
function extractCurrentVersionSection(text) {
  // The first "## <semver>" section is the current release — the only region of
  // the changelog that describes present-day behavior. Later sections are history
  // and may legitimately cite numbers that are no longer true.
  const m = text.match(/^## \d+\.\d+\.\d+.*$/m);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const next = rest.match(/^## \d+\.\d+\.\d+.*$/m);
  return next ? text.slice(m.index, m.index + m[0].length + next.index) : text.slice(m.index);
}

function extractVersionSection(text, version) {
  // Extract one specific release section by its exact semver heading, bounded by
  // the next "## <semver>" heading. Used to anchor history assertions (e.g. the
  // 2.4.0 module/budget claims) independently of which section is currently first.
  const escaped = version.replace(/\./g, '\\.');
  const m = text.match(new RegExp('^## ' + escaped + '.*$', 'm'));
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const next = rest.match(/^## \d+\.\d+\.\d+.*$/m);
  return next ? text.slice(m.index, m.index + m[0].length + next.index) : text.slice(m.index);
}

function currentStaleBehaviorClaims(text) {
  // Phrases that would assert a PRESENT behavior that is no longer true.
  // Historical phrasing ("the old 8000-character truncation was removed") is allowed.
  const patterns = [/\b8000[- ]character window/i, /truncates? (at|to) 8000/i, /cut at 8000/i, /\b800 chars?\b/i];
  return patterns.filter((re) => re.test(text));
}

function searchPipelineSectionIndex(text) {
  const m = text.match(/^#+.*retrieval pipeline.*$/im);
  return m ? m.index : -1;
}

function lineIndexOf(text, pattern) {
  const m = text.match(pattern);
  if (!m) return -1;
  return text.slice(0, m.index).split(/\r?\n/).length;
}
