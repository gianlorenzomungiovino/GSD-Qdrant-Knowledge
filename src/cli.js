#!/usr/bin/env node

/**
 * GSD + Qdrant CLI - Main entry point (v2.3.2+)
 *
 * Architecture:
 * - Installed globally or locally via npm (bin entries)
 * - Project setup creates ONLY config files (.mcp.json, root AGENTS.md) — no git
 *   hooks anymore. Two sync paths: (1) CLASSIC — `setup`/`sync` run a full,
 *   unbounded sync (v2.4.0 semantics); (2) LAZY — the MCP auto_retrieve tool
 *   triggers a debounced, isolated sync child (bounded), and CLI `context`
 *   spawns a classic sync in the background when files changed
 * - NO JavaScript files are copied into the project
 */

const { spawnSync } = require('child_process');
const readline = require('readline');
const fs = require('fs');
const { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, unlinkSync } = fs;
const { join, dirname, basename, resolve } = require('path');

const PROJECT_ROOT = process.cwd();
const DEFAULT_QDRANT_URL = 'http://localhost:6333';
const OLD_TOOL_DIR_NAME = 'gsd-qdrant-knowledge';

// Single canonical CLI name for every banner (help header + all command titles).
// Banner format: '<emoji> GSD-Qdrant-Knowledge — <Label>'. Emojis stay as visual
// cues; the name token must never drift (uniqueness across all CLI outputs).
// The lowercase form remains only as the npm bin name in usage lines.
const CLI_NAME = 'GSD-Qdrant-Knowledge';
const banner = (emoji, label) => `${emoji} ${CLI_NAME} — ${label}`;

// ─── ANSI styling shared with the table renderer ─────────────────────
const { colorize, ANSI } = require(findFileInCliRoot('re-ranking.js') || 'src/re-ranking.js');
const title = (msg) => colorize(msg, ANSI.bold + ANSI.cyan);
const ok = (msg) => colorize(msg, ANSI.bold + ANSI.green);
const fail = (msg) => colorize(msg, ANSI.bold + ANSI.red);
const dim = (msg) => colorize(msg, ANSI.dim);
const label = (msg) => colorize(msg, ANSI.bold);

// Live indexing progress bar on stderr — only when stderr is a terminal.
// Piped/non-TTY (tests) returns undefined, so sync stays clean and integration
// tests that grep stdout for "Sync complete" are unaffected.
function progressRenderer() {
  if (!process.stderr.isTTY) return undefined;
  const barLen = 20;
  return (done, total) => {
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    const filled = Math.round((done / (total || 1)) * barLen);
    const bar = colorize('█'.repeat(filled), ANSI.green) + dim('█'.repeat(Math.max(barLen - filled, 0)));
    process.stderr.write(`\r  ${bar} ${Math.floor(done)}/${total} ${colorize(`${pct}%`, ANSI.bold)}   `);
  };
}

// ─── Argument parsing ────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      positional.push(argv[i]);
    }
  }
  return { positional, args };
}

/**
 * Extract configuration flags from CLI args.
 * CLI flags override process.env which overrides defaults.
 */
function parseCliConfigFlags(cliArgs) {
  return {
    QDRANT_URL: cliArgs['qdrant-url'] || process.env.QDRANT_URL || DEFAULT_QDRANT_URL,
    COLLECTION_NAME: cliArgs['collection'] || process.env.COLLECTION_NAME || 'gsd_memory',
    QDRANT_QUANTIZATION: cliArgs['quantization'] !== undefined ? cliArgs['quantization'] : (process.env.QDRANT_QUANTIZATION || 'turbo'),
    QDRANT_TURBO_BITS: cliArgs['turbo-bits'] || process.env.QDRANT_TURBO_BITS || 'bits8',
    QDRANT_CHUNK_MAX: cliArgs['chunk-max'] || process.env.QDRANT_CHUNK_MAX || '1500',
    QDRANT_CHUNK_OVERLAP: cliArgs['chunk-overlap'] || process.env.QDRANT_CHUNK_OVERLAP || '0', // guard lines at forced edges only (R004)
    GSD_QDRANT_VERBOSE: cliArgs['verbose'] ? '1' : (process.env.GSD_QDRANT_VERBOSE || ''),
  };
}

/**
 * Resolve the project directory a mutating lifecycle command acts on:
 * --project <path> (setup/uninstall/migrate) → absolute path; default cwd.
 * The template's sync already resolves --project from process.argv, so this
 * mirrors the same contract for config-file writes and artifact removal.
 */
function resolveTargetRoot(args) {
  return typeof args['project'] === 'string' ? resolve(args['project']) : PROJECT_ROOT;
}

// ─── MCP Server path resolution (for .mcp.json generation) ───────────

/**
 * Resolve the command to use for gsd-qdrant-mcp.
 * Tries: npm bin resolution → global npm root → fallback to bare command name.
 */
function getMcpServerCommand() {
  // 1. Try to resolve via require (works for local/global npm installs)
  try {
    const resolved = require.resolve('gsd-qdrant-knowledge');
    const mcpPath = join(dirname(resolved), 'src', 'gsd-qdrant-mcp', 'index.js');
    if (existsSync(mcpPath)) {
      return { command: 'node', args: [mcpPath] };
    }
  } catch (_) {}

  // 2. Try __dirname relative paths (works when CLI is run directly from source)
  const cliRoot = __dirname;
  const relativePaths = [
    join(cliRoot, 'gsd-qdrant-mcp', 'index.js'),
    join(dirname(cliRoot), 'src', 'gsd-qdrant-mcp', 'index.js'),
    join(cliRoot, '..', 'src', 'gsd-qdrant-mcp', 'index.js'),
  ];
  for (const p of relativePaths) {
    if (existsSync(p)) {
      return { command: 'node', args: [p] };
    }
  }

  // 3. Try global npm root
  try {
    const result = spawnSync('npm', ['root', '-g'], { shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
    if (result.status === 0) {
      const globalModules = result.stdout.toString().trim();
      const mcpPath = join(globalModules, 'gsd-qdrant-knowledge', 'src', 'gsd-qdrant-mcp', 'index.js');
      if (existsSync(mcpPath)) {
        return { command: 'node', args: [mcpPath] };
      }
    }
  } catch (_) {}

  // 4. Last resort: try to find package.json to derive path
  const pkgPath = findFileInCliRoot('package.json');
  if (pkgPath) {
    const mcpPath = join(dirname(pkgPath), 'src', 'gsd-qdrant-mcp', 'index.js');
    if (existsSync(mcpPath)) {
      return { command: 'node', args: [mcpPath] };
    }
  }

  // 5. Absolute fallback: assume installed in standard npm location
  const nodePrefix = process.env.APPDATA ? join(process.env.APPDATA, 'npm') : '/usr/local';
  const fallbackPaths = [
    join(nodePrefix, 'node_modules', 'gsd-qdrant-knowledge', 'src', 'gsd-qdrant-mcp', 'index.js'),
    join(nodePrefix, '..', 'lib', 'node_modules', 'gsd-qdrant-knowledge', 'src', 'gsd-qdrant-mcp', 'index.js'),
  ];
  for (const p of fallbackPaths) {
    if (existsSync(p)) {
      return { command: 'node', args: [p] };
    }
  }

  // Should never reach here if package is installed correctly
  console.error('❌ Cannot find gsd-qdrant-mcp server. Is gsd-qdrant-knowledge installed?');
  process.exit(1);
}

// ─── Helper utilities ────────────────────────────────────────────────

function findFileInCliRoot(filename) {
  const cliRoot = __dirname;
  const candidates = [
    join(cliRoot, filename),
    join(dirname(cliRoot), filename),       // package root (global/local npm install)
    join(dirname(cliRoot), 'src', filename), // src/ relative to package root
    join(process.cwd(), filename),           // fallback: cwd
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function readJsonFile(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJsonFile(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

/**
 * Read MCP server configuration from .mcp.json.
 * Returns { collectionName, qdrantUrl } or null values if not found.
 */
function readMcpConfig() {
  const mcpJsonPath = join(PROJECT_ROOT, '.mcp.json');
  if (!existsSync(mcpJsonPath)) return { collectionName: null, qdrantUrl: null };
  const mcpConfig = readJsonFile(mcpJsonPath, null);
  return {
    collectionName: mcpConfig?.mcpServers?.['gsd-qdrant']?.env?.COLLECTION_NAME || null,
    qdrantUrl: mcpConfig?.mcpServers?.['gsd-qdrant']?.env?.QDRANT_URL || null,
  };
}

/**
 * Resolve COLLECTION_NAME: CLI flag → .mcp.json → error.
 */
function resolveCollectionName(cliArgs) {
  let collectionName = cliArgs['collection'] || null;
  if (!collectionName) {
    const mcp = readMcpConfig();
    collectionName = mcp.collectionName || null;
  }
  // Fallback to system env (source of truth per M001)
  if (!collectionName) {
    collectionName = process.env.COLLECTION_NAME || null;
  }
  return collectionName;
}

/**
 * Resolve QDRANT_URL: CLI flag → .mcp.json → default.
 */
function resolveQdrantUrl(cliArgs) {
  let qdrantUrl = cliArgs['qdrant-url'] || null;
  if (!qdrantUrl) {
    const mcp = readMcpConfig();
    qdrantUrl = mcp.qdrantUrl;
  }
  return qdrantUrl || DEFAULT_QDRANT_URL;
}

/**
 * Resolve quantization from existing Qdrant collection.
 * Returns { quantization: 'turbo'|'none', turboBits: string|null } or null if collection doesn't exist.
 */
async function resolveCollectionQuantization(collectionName, qdrantUrl) {
  try {
    const { QdrantClient } = require('@qdrant/js-client-rest');
    const client = new QdrantClient({ url: qdrantUrl });
    const existing = await client.getCollection(collectionName);
    const existingQuant = existing?.config?.quantization_config?.turbo;
    if (existingQuant) {
      return { quantization: 'turbo', turboBits: existingQuant.bits };
    }
    return { quantization: 'none', turboBits: null };
  } catch (err) {
    return null; // Collection doesn't exist
  }
}

// ─── Setup command (v2.3.3) ──────────────────────────────────────────

/**
 * Setup the project for GSD + Qdrant integration.
 * Creates minimal config files only — no JS copying.
 * Uses async/await identical to runSync() for consistent behavior.
 */
async function setupProject() {
  console.log(title(banner('🚀', 'Project Setup')) + '\n');

  const { positional, args } = parseArgs(process.argv);
  const config = parseCliConfigFlags(args);
  const mcpCommand = getMcpServerCommand();

  // --project <path>: the TARGET project directory — .mcp.json, AGENTS.md and
  // the MCP registration are written there (not cwd), and the initial sync
  // indexes the same path (template resolveProjectRoot reads process.argv).
  const targetRoot = resolveTargetRoot(args);
  if (typeof args['project'] === 'string') mkdirSync(targetRoot, { recursive: true });

  // 1. Check for old installation artifacts
  const oldToolDir = join(targetRoot, OLD_TOOL_DIR_NAME);
  if (existsSync(oldToolDir)) {
    console.warn(`⚠️  Found old ${OLD_TOOL_DIR_NAME}/ directory.`);
    console.warn('   This is no longer used. Run `gsd-qdrant-knowledge migrate` to clean it up.');
    console.warn('   Continuing with new setup...\n');
  }

  // 2. Check if .mcp.json already configured
  const mcpJsonPath = join(targetRoot, '.mcp.json');
  const existingMcp = readJsonFile(mcpJsonPath, { mcpServers: {} });
  const mcpServers = existingMcp.mcpServers && typeof existingMcp.mcpServers === 'object'
    ? existingMcp.mcpServers
    : {};
  const hasGsdQdrant = 'gsd-qdrant' in mcpServers;

  // If already configured, check if user wants to change collection
  if (hasGsdQdrant) {
    const { args } = parseArgs(process.argv);
    const collectionFlag = args['collection'];
    const forceFlag = args['force'];

    if (!collectionFlag && !forceFlag) {
      console.log(fail('❌ Project already configured with GSD-Qdrant.'));
      console.log('   To change collection, run: gsd-qdrant-knowledge setup --collection <nome>');
      console.log('   To force re-setup, run: gsd-qdrant-knowledge setup --force');
      process.exit(0);
    }

    // If --collection is passed, update collection + quantization settings in .mcp.json
    if (collectionFlag && !forceFlag) {
      const env = {
        QDRANT_URL: config.QDRANT_URL,
        COLLECTION_NAME: collectionFlag,
        VECTOR_NAME: config.VECTOR_NAME,
      };

      // Use collection's quantization as source of truth if it already exists
      const quantInfo = await resolveCollectionQuantization(collectionFlag, config.QDRANT_URL);
      if (quantInfo) {
        env.QDRANT_QUANTIZATION = quantInfo.quantization;
        if (quantInfo.quantization === 'turbo' && quantInfo.turboBits) {
          env.QDRANT_TURBO_BITS = quantInfo.turboBits;
          console.log(`📝 Collection '${collectionFlag}' uses TurboQuant (${quantInfo.turboBits}).`);
        } else {
          console.log(`📝 Collection '${collectionFlag}' has no quantization.`);
        }
      } else {
        // Collection doesn't exist — use CLI/default values
        env.QDRANT_QUANTIZATION = config.QDRANT_QUANTIZATION || 'turbo';
        if (config.QDRANT_QUANTIZATION !== 'none') {
          env.QDRANT_TURBO_BITS = config.QDRANT_TURBO_BITS || 'bits8';
        }
        console.log(`📝 Collection '${collectionFlag}' not found. Using CLI defaults.`);
      }

      const desiredServerConfig = {
        command: mcpCommand.command,
        args: [...(mcpCommand.args || []), '--project', targetRoot],
        env,
      };

      mcpServers['gsd-qdrant'] = desiredServerConfig;
      existingMcp.mcpServers = mcpServers;
      writeJsonFile(mcpJsonPath, existingMcp);
      console.log(`📝 Updated .mcp.json: COLLECTION_NAME = ${collectionFlag}`);
      console.log('ℹ️  Collection changed. Run `gsd-qdrant-knowledge sync` to re-index.');
      process.exit(0);
    }
  }

  // 2b. Create or overwrite .mcp.json (--force or first-time setup)
  const env = {
    QDRANT_URL: config.QDRANT_URL,
    COLLECTION_NAME: config.COLLECTION_NAME,
    VECTOR_NAME: config.VECTOR_NAME,
  };

  // Use collection's quantization as source of truth if it already exists
  const quantInfo = await resolveCollectionQuantization(config.COLLECTION_NAME, config.QDRANT_URL);
  if (quantInfo) {
    env.QDRANT_QUANTIZATION = quantInfo.quantization;
    if (quantInfo.quantization === 'turbo' && quantInfo.turboBits) {
      env.QDRANT_TURBO_BITS = quantInfo.turboBits;
      console.log(`📝 Collection '${config.COLLECTION_NAME}' uses TurboQuant (${quantInfo.turboBits}).`);
    } else {
      console.log(`📝 Collection '${config.COLLECTION_NAME}' has no quantization.`);
    }
  } else {
    // Collection doesn't exist — use CLI/default values
    env.QDRANT_QUANTIZATION = config.QDRANT_QUANTIZATION || 'turbo';
    if (config.QDRANT_QUANTIZATION !== 'none') {
      env.QDRANT_TURBO_BITS = config.QDRANT_TURBO_BITS || 'bits8';
    }
    console.log(`📝 Collection '${config.COLLECTION_NAME}' not found. Using CLI defaults.`);
  }

  const desiredServerConfig = {
    command: mcpCommand.command,
    args: [...(mcpCommand.args || []), '--project', targetRoot],
    env,
  };

  mcpServers['gsd-qdrant'] = desiredServerConfig;
  existingMcp.mcpServers = mcpServers;
  writeJsonFile(mcpJsonPath, existingMcp);
  console.log('📝 Created/Updated: .mcp.json');

  // 3. Ensure Qdrant instructions in root AGENTS.md (version-aware, marker-delimited).
  // AGENTS.md is the cross-agent standard (pi, Codex, Cursor, Gemini, Copilot,
  // Windsurf) and is NOT regenerated by gsd-pi — unlike .gsd/KNOWLEDGE.md, which
  // gsd-pi owns from the memories DB and folds external blocks into.
  // Single source of truth: knowledge-instructions.js (HTML markers + version + example table).
  // Older installs wrote the block into .gsd/KNOWLEDGE.md; ensureKnowledgeInstructions
  // migrates it out (removes the legacy marked/unmarked block from that file).
  const instructionsPath = join(targetRoot, 'AGENTS.md');
  const instructionsScript = findFileInCliRoot('knowledge-instructions.js');
  if (existsSync(instructionsScript)) {
    // Creates the file if absent, or updates/replaces the marked block if present,
    // and migrates any legacy block out of .gsd/KNOWLEDGE.md.
    try {
      const { ensureKnowledgeInstructions } = require(instructionsScript);
      ensureKnowledgeInstructions({ cwd: targetRoot });
    } catch (err) {
      console.warn('⚠️  Knowledge instructions update failed:', err.message);
    }
  } else if (!existsSync(instructionsPath)) {
    // Defensive fallback (package should always ship knowledge-instructions.js).
    mkdirSync(dirname(instructionsPath), { recursive: true });
    const pkgPath = findFileInCliRoot('package.json');
    const pkg = pkgPath ? JSON.parse(readFileSync(pkgPath, 'utf8')) : { version: '2.3.2' };
    const markedBlock = [
      '<!-- gsd-qdrant-knowledge:start -->',
      '# GSD-QDRANT-TEMPLATE-VERSION: ' + pkg.version,
      'GSD-Qdrant is installed. Use `auto_retrieve` (via `gsd-qdrant` MCP server) to query cross-project knowledge.',
      '<!-- gsd-qdrant-knowledge:end -->',
    ].join('\n') + '\n';
    writeFileSync(instructionsPath, markedBlock, 'utf8');
    console.log('📝 Created: AGENTS.md');
  }

  console.log(`📁 Project: ${basename(targetRoot)}`);
  if (!existsSync(join(targetRoot, 'package.json'))) {
    console.log('ℹ️  No package.json — indexing documentation + source files by language; Node metadata is optional.');
  }
  // Run initial sync — identical flow to runSync()
  console.log('\n🔄 Running initial sync...');
  try {
    const templatePath = findFileInCliRoot('gsd-qdrant-template.js');
    if (!templatePath) {
      console.error('❌ Cannot find gsd-qdrant-template.js. Package may be corrupted.');
      process.exit(1);
    }
    const { GSDKnowledgeSync, setupShutdownHandler } = require(templatePath);
    const { args } = parseArgs(process.argv);
    const config = parseCliConfigFlags(args);
    // Template resolves --project itself from process.argv (resolveProjectRoot),
    // so the initial sync indexes targetRoot and owns its sync-state there.
    const sync = new GSDKnowledgeSync(config);

    // Check quantization mismatch before init (setup only)
    try {
      const existing = await sync.client.getCollection(sync.collectionName);
      const existingQuant = existing?.config?.quantization_config?.turbo;
      const requestedQuant = sync.quantizationEnabled ? sync.turboBits : 'none';
      const existingQuantStr = existingQuant ? existingQuant.bits : 'none';
      if (existingQuantStr !== requestedQuant) {
        console.log(`⚠️  Collection '${sync.collectionName}' already exists with quantization ${existingQuantStr} — flag ignored.`);
        console.log(`   To change quantization, delete the collection and run setup again.`);
      }
    } catch (_) {}

    await sync.init();
    setupShutdownHandler();
    // Resource control: never pile the initial sync onto a live in-flight sync.
    const locked = await lockForForegroundSync(sync);
    if (!locked) {
      console.error('\n❌ Initial sync skipped: another sync is still in progress — run `sync` again shortly.');
      process.exit(1);
    }
    let summary;
    try {
      summary = await sync.syncToGsdMemory({ onProgress: progressRenderer() });
    } finally {
      await sync.releaseSyncLock();
    }
    if (process.stderr.isTTY) process.stderr.write('\n');
    console.log(ok(`✅ Initial sync complete! Indexed: ${summary.total}`));
    console.log('\n' + ok('✅ Setup complete') + dim('. Use `gsd-qdrant-knowledge context <query>` to search.'));
  } catch (syncErr) {
    console.error('\n❌ Initial sync failed.');
    console.error('   Error:', syncErr.message);
    console.error('   Make sure QDrant is running and the collection exists.');
    process.exit(1);
  }
}

// ─── Migrate command (cleanup old installation) ──────────────────────

function migrateProject() {
  console.log(title(banner('🔄', 'Migration')) + '\n');

  const targetRoot = resolveTargetRoot(parseArgs(process.argv));
  const oldToolDir = join(targetRoot, OLD_TOOL_DIR_NAME);
  if (!existsSync(oldToolDir)) {
    console.log('ℹ️  No old installation found. Nothing to migrate.');
    return;
  }

  console.log(`🧹 Removing old ${OLD_TOOL_DIR_NAME}/ directory...`);
  rmSync(oldToolDir, { recursive: true, force: true });
  console.log(`✅ Removed: ${OLD_TOOL_DIR_NAME}/`);

  // Clean up .gitignore entry
  removeFromGitignore(targetRoot, `${OLD_TOOL_DIR_NAME}/`);

  // Clean up old MCP config if it exists in the old directory
  const oldMcpPath = join(oldToolDir, 'mcp.json'); // already deleted, but just in case
  // Clean up old root .mcp.json registration (will be recreated by setup)
  removeRootMcpRegistration(targetRoot);

  console.log('\n' + ok('✅ Migration complete') + dim('. Run `gsd-qdrant-knowledge setup` to configure the new architecture.'));
}

// ─── Uninstall command ───────────────────────────────────────────────

async function uninstallProjectArtifacts() {
  // Step 1: Clean up Qdrant collection
  const { args } = parseArgs(process.argv);
  const collectionName = resolveCollectionName(args);
  const targetRoot = resolveTargetRoot(args);

  if (!collectionName) {
    console.log('❌ COLLECTION_NAME not found in .mcp.json. Run setup first.');
    return;
  }

  try {
    const templatePath = findFileInCliRoot('gsd-qdrant-template.js');
    if (templatePath) {
      const { GSDKnowledgeSync } = require(templatePath);
      const sync = new GSDKnowledgeSync({ COLLECTION_NAME: collectionName });
      const deleted = await sync.deleteAllProjectPoints();
      if (deleted > 0) {
        console.log(`🧹 Qdrant: Deleted ${deleted} point(s) for project '${sync.projectName}'`);
      } else {
        console.log(`ℹ️  Qdrant: No points found for project '${sync.projectName}'`);
      }
    }
  } catch (err) {
    console.warn('⚠️  Qdrant cleanup skipped:', err.message);
  }

  // Step 2: Remove local artifacts
  removeRootMcpRegistration(targetRoot);

  const hooksDir = join(targetRoot, '.git', 'hooks');
  if (existsSync(hooksDir)) {
    // Legacy git-hook cleanup: the post-commit hook is retired in favour of lazy
    // delta-sync on retrieval; uninstall removes leftover hooks (including the bare
    // no-extension file, which is the one git actually executes) if they were ours.
    for (const hook of ['post-commit', 'post-commit.sh', 'post-commit.bat', 'post-commit.ps1']) {
      const hookPath = join(hooksDir, hook);
      if (existsSync(hookPath)) {
        try {
          const content = readFileSync(hookPath, 'utf8');
          if (content.includes('gsd-qdrant-knowledge')) {
            unlinkSync(hookPath);
            console.log(`🧹 Removed: .git/hooks/${hook}`);
          }
        } catch (_) {}
      }
    }
  }

  // Remove old directory if it still exists
  if (existsSync(join(targetRoot, OLD_TOOL_DIR_NAME))) {
    rmSync(join(targetRoot, OLD_TOOL_DIR_NAME), { recursive: true, force: true });
    console.log(`🧹 Removed: ${OLD_TOOL_DIR_NAME}/`);
  }

  // Remove auto-retrieve instructions
  const instructionsScript = findFileInCliRoot('knowledge-instructions.js');
  if (existsSync(instructionsScript)) {
    try {
      const { removeKnowledgeInstructions } = require(instructionsScript);
      removeKnowledgeInstructions({ cwd: targetRoot });
    } catch (err) {
      console.warn('⚠️  Knowledge instructions cleanup failed:', err.message);
    }
  }

  // Remove tool runtime artifacts: .gsd/.qdrant-sync-state.json and the transient
  // .gsd/.qdrant-sync.lock. The sync-state is tool-owned ground truth (indexed_*
  // paths), so leaving it stale after uninstall makes no sense; the collection
  // points are already gone above, and setup will rebuild a fresh state on reinstall.
  const runtimeTemplatePath = findFileInCliRoot('gsd-qdrant-template.js');
  if (runtimeTemplatePath) {
    try {
      const { GSDKnowledgeSync } = require(runtimeTemplatePath);
      const runtimeSync = new GSDKnowledgeSync({ COLLECTION_NAME: collectionName });
      const runtime = await runtimeSync.cleanupSyncRuntime();
      if (runtime.warning) {
        console.warn(`⚠️  Sync runtime state kept (${runtime.warning}) — finish the sync, then uninstall again.`);
      } else if (runtime.removed.length) {
        console.log(`🧹 Removed sync runtime: ${runtime.removed.map((p) => basename(p)).join(', ')}`);
      }
    } catch (err) {
      console.warn('⚠️  Sync runtime cleanup failed:', err.message);
    }
  }

  // Note about the embedding model cache
  const home = process.env.HOME || process.env.USERPROFILE || '.';
  // Derive the cache path from the resolved model id so it follows EMBEDDING_MODEL
  // (same source as install-model.js and the sync template) instead of hardcoding bge-m3.
  const modelId = process.env.EMBEDDING_MODEL || 'Xenova/bge-m3';
  const [modelOrg, modelName] = modelId.split('/');
  const modelCachePath = join(home, '.cache', 'huggingface', 'hub', modelOrg, modelName);
  console.log(`\n💡 Embedding model cache: ${modelCachePath}`);
  console.log('   This model was pre-installed by gsd-qdrant-knowledge.');
  console.log('   If you no longer need it, you can safely delete this directory.');
  console.log('   Other models in this cache are shared and will NOT be removed.');
}

// ─── Gitignore helpers ───────────────────────────────────────────────

async function removeFromGitignore(projectRoot, entry) {
  const gitignorePath = join(projectRoot, '.gitignore');
  if (!existsSync(gitignorePath)) return;
  const content = await fs.promises.readFile(gitignorePath, 'utf8');
  const next = content
    .split('\n')
    .filter(line => line.trim() !== entry)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  if (next !== content) {
    await fs.promises.writeFile(gitignorePath, next, 'utf8');
    console.log(`🧹 Removed '${entry}' from .gitignore`);
  }
}

// ─── Status command ────────────────────────────────────────────────

async function showStatus() {
  console.log(title(banner('🔍', 'Status')) + '\n');

  const { args } = parseArgs(process.argv);
  const collectionName = resolveCollectionName(args);
  const qdrantUrl = resolveQdrantUrl(args);

  const templatePath = findFileInCliRoot('gsd-qdrant-template.js');
  if (!templatePath) {
    console.log(fail('❌ Template not found'));
    return;
  }

  const { GSDKnowledgeSync, turboCompressionRatio } = require(templatePath);
  const sync = new GSDKnowledgeSync({ QDRANT_URL: qdrantUrl });

  // ── Collection status (project-specific) ──
  if (collectionName) {
    try {
      const count = await sync.client.count(collectionName);
      const info = await sync.client.getCollection(collectionName);

      console.log(title('Collection:') + '\n');
      console.log(`  ${label('Name')}       : ${colorize(collectionName, ANSI.cyan)}`);
      console.log(`  ${label('Points')}     : ${colorize(String(count.count || count.total || 0), ANSI.bold)}`);

      // Named vectors config
      const vectorsConfig = info?.config?.params?.vectors;
      if (vectorsConfig && typeof vectorsConfig === 'object') {
        const vecConfig = vectorsConfig[Object.keys(vectorsConfig)[0]];
        if (vecConfig) {
          console.log(`  ${label('Vectors')}    : ${vecConfig.size || 'N/A'}`);
          console.log(`  ${label('Distance')}   : ${colorize((vecConfig.distance || 'N/A').toUpperCase(), ANSI.cyan)}`);
        }
      }

      console.log(`  ${label('Shards')}     : ${info?.shards_count || info?.number_of_shards || 1}`);

      // Quantization
      const quantConfig = info?.config?.quantization_config;
      // Compression ratio computed from bits, not a fixed 2-entry map: fp32 is
      // 32 bits/dim → ratio = 32/bitCount. Covers bits8 (4x), bits4 (8x) AND the
      // legacy extreme bits (bits2 → 16x, bits1_5 → ~21.3x, bits1 → 32x) that a
      // server still accepts on existing collections; flag them so status is
      // honest instead of printing N/A.
      if (quantConfig?.turbo) {
        const bits = String(quantConfig.turbo.bits || 'unknown');
        const ratio = turboCompressionRatio(bits);
        console.log(`  ${label('Quantization')}: ${colorize(`Turbo (${bits}${ratio ? ', ' + ratio : ''})`, ANSI.magenta)}`);
      } else if (quantConfig?.scalar) {
        console.log(`  ${label('Quantization')}: Scalar (${quantConfig.scalar.type || 'unknown'})`);
      } else {
        console.log(`  ${label('Quantization')}: ${dim('none')}`);
      }

      // Segments
      const segments = info?.segments || {};
      const segmentEntries = Object.entries(segments);
      if (segmentEntries.length > 0) {
        console.log('\n' + title('Segments:') + '\n');
        for (const [type, seg] of segmentEntries) {
          console.log(`    ${colorize(type, ANSI.cyan)}: ${seg.vector_data?.points_count || 0} points`);
        }
      }
    } catch (err) {
      console.log(fail(`❌ Collection not found or error: ${err.message}`));
    }
  } else {
    console.log('No project setup found. Run `gsd-qdrant-knowledge setup` to initialize.');
  }

  // ── Server status ──
  try {
    const allCollections = await sync.client.getCollections();
    const collections = allCollections?.collections || [];

    console.log(title('\nServer:') + '\n');
    console.log(`  ${label('URL')}        : ${colorize(qdrantUrl, ANSI.cyan)}`);

    if (collections.length > 0) {
      console.log('\n  ' + title(`Collections (${collections.length})`) + ':\n');
      for (const col of collections) {
        const name = col.name || col;
        const count = await sync.client.count(name).catch(() => ({ count: 0 }));
        console.log(`    ${colorize(name, ANSI.cyan)}: ${count.count || 0} points`);
      }
    } else {
      console.log('\n  ' + title('Collections (0)') + '\n');
    }
  } catch (err) {
    console.log(fail(`\n❌ Server connection failed: ${err.message}`));
  }

  // ── MCP config ──
  const hasMcpServer = collectionName !== null;
  if (hasMcpServer) {
    console.log('\n' + title('MCP Server:') + ' ' + ok('configured'));
  } else {
    console.log('\n' + title('MCP Server:') + ' ' + fail('not configured'));
  }
}

async function deleteCollection(collectionName) {
  // Read config first
  const { args } = parseArgs(process.argv);
  const config = parseCliConfigFlags(args);

  // Verify collection exists
  const templatePath = findFileInCliRoot('gsd-qdrant-template.js');
  if (!templatePath) {
    console.log('❌ Template not found');
    return;
  }

  const { GSDKnowledgeSync } = require(templatePath);
  const sync = new GSDKnowledgeSync(config);

  let collectionExists = false;
  try {
    const collections = await sync.client.getCollections();
    collectionExists = collections?.collections?.some(c => c.name === collectionName) || false;
  } catch (err) {
    console.log(`❌ Cannot verify collection: ${err.message}`);
    return;
  }

  if (!collectionExists) {
    console.log(`❌ Collection '${collectionName}' does not exist.`);
    return;
  }

  // Irreversible action — require explicit confirmation
  console.log(`\n⚠️  WARNING: This will permanently delete the collection '${collectionName}'.`);
  console.log(`    All ${collectionName} data will be lost. This action cannot be undone.\n`);

  const answer = await new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('  Type "yes" to confirm: ', (response) => {
      rl.close();
      resolve(response.trim().toLowerCase());
    });
  });

  if (answer !== 'yes') {
    console.log('❌ Delete cancelled.');
    return;
  }

  try {
    await sync.client.deleteCollection(collectionName);
    console.log(`✅ Collection '${collectionName}' deleted`);
  } catch (err) {
    console.log(`❌ Delete failed: ${err.message}`);
  }
}

// ─── MCP registration helpers ────────────────────────────────────────

function removeRootMcpRegistration(root = PROJECT_ROOT) {
  const rootMcpPath = join(root, '.mcp.json');
  if (!existsSync(rootMcpPath)) return;
  const current = readJsonFile(rootMcpPath, null);
  if (!current || !current.mcpServers || !current.mcpServers['gsd-qdrant']) return;
  delete current.mcpServers['gsd-qdrant'];
  if (Object.keys(current.mcpServers).length === 0) {
    unlinkSync(rootMcpPath);
    console.log('🧹 Removed: .mcp.json');
    return;
  }
  writeJsonFile(rootMcpPath, current);
  console.log('🧹 Updated: .mcp.json');
}

// ─── Sync command ────────────────────────────────────────────────────

async function runSync() {
  console.log(title(banner('🔁', 'Sync')) + '\n');
  try {
    const templatePath = findFileInCliRoot('gsd-qdrant-template.js');
    if (!templatePath) {
      console.error('❌ Cannot find gsd-qdrant-template.js.');
      process.exit(1);
    }

    const { args } = parseArgs(process.argv);
    const collectionName = resolveCollectionName(args);
    if (!collectionName) {
      console.error('No project setup found. Run `gsd-qdrant-knowledge setup` to initialize.');
      process.exit(1);
    }

    const qdrantUrl = resolveQdrantUrl(args);

    const config = parseCliConfigFlags(args);
    config.COLLECTION_NAME = collectionName;
    config.QDRANT_URL = qdrantUrl;

    // Read quantization settings from .mcp.json if not overridden by CLI flags
    const mcpJsonPath = join(PROJECT_ROOT, '.mcp.json');
    if (existsSync(mcpJsonPath) && args['quantization'] === undefined) {
      try {
        const mcpConfig = JSON.parse(readFileSync(mcpJsonPath, 'utf8'));
        const serverConfig = mcpConfig.mcpServers?.['gsd-qdrant'];
        if (serverConfig?.env?.QDRANT_QUANTIZATION) {
          config.QDRANT_QUANTIZATION = serverConfig.env.QDRANT_QUANTIZATION;
        }
        if (serverConfig?.env?.QDRANT_TURBO_BITS) {
          config.QDRANT_TURBO_BITS = serverConfig.env.QDRANT_TURBO_BITS;
        }
      } catch (_) {}
    }

    const { GSDKnowledgeSync } = require(templatePath);
    const sync = new GSDKnowledgeSync(config);
    // CLI foreground sync keeps v2.4.0 semantics: NO thread cap by default (full
    // speed, every core). The opt-in knob GSD_QDRANT_ONNX_THREADS still applies
    // when set explicitly; the detached lazy-sync child keeps its own default cap
    // (see gsd-qdrant-sync-child.js) — the cap belongs to the background path only.
    await sync.init();
    // Progress bar: a live bar on stderr (only when stdout/stderr is a terminal),
    // so piped/non-TTY output stays clean and integration tests are unaffected.
    const onProgress = progressRenderer();
    // Resource control: hold the sync lock atomically so a detached lazy-sync child
    // is detectable by later context/retrieval calls — and never pile a foreground
    // sync onto a live in-flight one (bounded wait, then fail loudly).
    const locked = await lockForForegroundSync(sync);
    if (!locked) {
      console.error(fail('❌ Sync failed:') + ' another sync is still in progress — try again shortly.');
      process.exit(1);
    }
    let summary;
    try {
      summary = await sync.syncToGsdMemory({ onProgress });
    } finally {
      await sync.releaseSyncLock();
    }
    if (process.stderr.isTTY) process.stderr.write('\n');
    console.log(ok(`✅ Sync complete: ${summary.total} indexed, ${summary.deleted || 0} orphans deleted`));
  } catch (err) {
    console.error(fail('❌ Sync failed:') + ' ' + err.message);
    process.exit(1);
  }
}

// ─── Context command ─────────────────────────────────────────────────

// Resource control (foreground syncs): a CLI sync/setup must never pile onto a
// live in-flight sync (detached lazy child or another CLI sync) — concurrent
// all-core ONNX syncs saturate the machine. Wait bounded (2 min) for the holder
// to finish, then acquire atomically. Returns true when the lock is held.
async function lockForForegroundSync(sync) {
  if (await sync.acquireSyncLock()) return true;
  console.log(dim('ℹ️  Another sync is in flight — waiting for it to finish (up to 2 min)...'));
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    if (!(await sync.isSyncLockHeld()) && (await sync.acquireSyncLock())) return true;
  }
  return false;
}

// Lazy delta-sync trigger for the CLI retrieval entry point (`context`). It NEVER
// runs a sync unless both guards pass (no in-flight sync AND real file changes).
// The spawned child is a CLASSIC sync run (unbounded, v2.4.0 semantics): the
// bounded/capped sync is EXCLUSIVE to the isolated MCP lazy-sync child. Failures
// degrade to stderr only — a retrieval must never fail because of a background
// sync attempt.
async function triggerLazySync(sync, opts = {}) {
  try {
    // Guard 1: no sync in flight (in-process flag OR a live lock from another
    // process). Guard 2: files really changed. Spawn a detached background sync
    // so CLI context latency stays unchanged; the child holds the lock, so a
    // burst of context calls triggers at most one sync (never a sync storm).
    if (await sync.isSyncInFlight()) return;
    // Resource control: background-sync cooldown — repeated context calls must not
    // spawn a fresh model-load + sync child every time (knob: GSD_QDRANT_SYNC_COOLDOWN_MS).
    // Crash-recovery exception: a stale lock (dead pid) means the last child died
    // mid-flight — respawn is recovery, so the cooldown must not suppress it.
    if (await sync.isBackgroundSyncInCooldown() && !(await sync.isStaleSyncLock())) return;
    if (!(await sync.hasFileChangesSinceLastSync())) return;
    const { spawn } = require('node:child_process');
    // Forward the resolved collection (and --project when the caller passed one) so
    // the background sync targets the SAME project/collection the context query
    // just used. Without this the child fell back to the gsd_memory default and
    // could write a full index into an unrelated collection (misdirected lazy
    // sync — e.g. from an unrelated cwd or a --collection flag).
    const spawnArgs = [join(__dirname, 'cli.js'), 'sync'];
    if (opts.collectionName) spawnArgs.push('--collection', opts.collectionName);
    if (opts.args && opts.args.project) spawnArgs.push('--project', String(opts.args.project));
    const child = spawn(process.execPath, spawnArgs, {
      cwd: PROJECT_ROOT,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    // Start the background-sync cooldown window (resource control).
    await sync.markBackgroundSync();
  } catch (err) {
    console.error(`[qdrant] lazy sync skipped: ${err && err.message ? err.message : String(err)}`);
  }
}

async function runContext(query) {
  const templatePath = findFileInCliRoot('gsd-qdrant-template.js');
  if (!templatePath) {
    console.error('❌ Cannot find gsd-qdrant-template.js.');
    process.exit(1);
  }

  const { GSDKnowledgeSync } = require(templatePath);
  const intentDetector = require(findFileInCliRoot('intent-detector.js') || 'src/intent-detector.js');

  // Load re-ranking utilities
  const {
    sortChunksByPosition,
    applyRecencyBoost,
    applySymbolBoost,
    applyBm25Boost,
    formatResultsForOutput,
    formatResultsForTable,
    formatConceptsSection,
  } = require(findFileInCliRoot('re-ranking.js') || 'src/re-ranking.js');
  const { bm25Rescore, bm25LexicalSearch } = require(findFileInCliRoot('bm25-rescore.js') || 'src/bm25-rescore.js');
  const { isLexicalIntent } = require(findFileInCliRoot('intent-detector.js') || 'src/intent-detector.js');

  // Load pattern detection
  const { getTopPatterns } = require(findFileInCliRoot('pattern-detection.js') || 'src/pattern-detection.js');

  // Load related concepts and docs
  const { findRelatedConcepts } = require(findFileInCliRoot('related-concepts.js') || 'src/related-concepts.js');
  const { findRelatedDocs } = require(findFileInCliRoot('related-docs.js') || 'src/related-docs.js');

  // Load the shared flat-record adapter (D014: the only new call-site logic here —
  // expansion itself lives in chunk-expander.js, shared with MCP, zero duplication)
  const { expandFlatResults } = require(findFileInCliRoot('chunk-expander.js') || 'src/chunk-expander.js');

  const project_id = basename(PROJECT_ROOT);

  if (!query) {
    console.log('❌ Please provide a query for context building.');
    console.log('Usage: gsd-qdrant-knowledge context <query>');
    process.exit(1);
  }

  const intent = intentDetector.detectIntent(query);
  const qdrantFilter = intentDetector.buildQdrantFilter(intent);

  const { args } = parseArgs(process.argv);
  // Default output is TERSE (table + correlated-file index): retrieved chunk
  // content is verbose and confusing — the agent gets full context via MCP
  // auto_retrieve instead. Pass --show-content (or legacy --table-only is now
  // the default) to opt into the expanded chunk dumps.
  const showContent = args['show-content'] === true;
  const collectionName = resolveCollectionName(args);
  if (!collectionName) {
    console.error('No project setup found. Run `gsd-qdrant-knowledge setup` to initialize.');
    process.exit(1);
  }

  const qdrantUrl = resolveQdrantUrl(args);

  const config = parseCliConfigFlags(args);
  config.COLLECTION_NAME = collectionName;
  config.QDRANT_URL = qdrantUrl;

  const { setupShutdownHandler } = require(templatePath);
  const sync = new GSDKnowledgeSync(config);
  await sync.init();
  setupShutdownHandler();

  const embeddedQuery = intentDetector.extractKeywords(query) || query;
  const vector = await sync.embedText(embeddedQuery);

  const SCORE_THRESHOLD = 0.70;
  const FALLBACK_THRESHOLD = 0.48;
  const LIMIT = 5;
  const GROUP_SIZE = 2;

  const start = Date.now();
  let hits = [];
  let groupCount = 0;

  // Qdrant 1.19: use queryGroups() — server-side grouping works
  try {
    const groupConfig = {
      vector: { name: sync.vectorName, vector },
      group_by: 'source',
      group_size: GROUP_SIZE,
      limit: LIMIT * 3,
      with_payload: true,
      with_vector: false,
    };
    if (qdrantFilter) groupConfig.filter = qdrantFilter;

    const groupedResults = await sync.client.queryGroups(sync.collectionName, groupConfig);
    groupCount = groupedResults.groups.length;
    for (const group of groupedResults.groups) {
      hits = hits.concat(group.hits);
    }
  } catch (groupErr) {
    console.warn('[qdrant] queryGroups failed:', groupErr.message);
  }

  const totalResults = hits.length;

  // Server-side BM25 re-score of the already-fetched candidates (S02-T2, D035).
  // Monotonic-additive: it only ever ADDS a bounded +0.10 term to the presented
  // score, so the found-list filter (on raw Qdrant score, applied below before the
  // boosts) stays unchanged and bm25 participates only in the re-ranking/top-N
  // ordering. Never throws: a missing full-text index or a failed text query
  // degrades to an empty map (bm25=0) and logs an observable skipped signal to stderr.
  let bm25Map;
  try {
    const rescore = await bm25Rescore(sync.client, sync.collectionName, hits.map(h => h.id), query, {
      logger: (event) => {
        if (event && event.kind === 'skipped') {
          console.error(`[qdrant] bm25 re-score skipped: ${event.reason}`);
        }
      },
    });
    bm25Map = rescore.map;
    if (!rescore.skipped) {
      console.error(`[qdrant] bm25 re-score: ${rescore.reScored} re-scored, 0 skipped`);
    }
  } catch (err) {
    bm25Map = new Map();
    console.error(`[qdrant] bm25 re-score skipped: ${err && err.message ? err.message : 'unknown error'}`);
  }

  // Filter on raw Qdrant score (same as MCP) — boosts applied after for ranking
  const aboveThreshold = hits.filter(h => h.score >= SCORE_THRESHOLD).length;
  let rankedHits = hits.filter(hit => hit.score >= SCORE_THRESHOLD);
  if (rankedHits.length < 2 && totalResults > 0) {
    rankedHits = hits.filter(hit => hit.score >= FALLBACK_THRESHOLD);
  }

  rankedHits = sortChunksByPosition(rankedHits);

  // ── Hybrid BM25 union (S05) ──────────────────────────────────────────────
  // Gated by morphological lexical intent (no hardcoded keywords). When the query
  // is identifier-dominant, run an autonomous BM25 text query WITHOUT a has_id filter
  // so identifier-bearing chunks the dense embedding missed can ENTER the pool. They
  // are added post-threshold (so the found-list threshold on dense hits is unchanged)
  // and carry their normalized BM25 score, capped at QDRANT_LEXICAL_LIMIT (default 3)
  // to keep the accumulated context lean. Never-throw: a missing index degrades to 0.
  if (isLexicalIntent(query)) {
    const lexLimit = parseInt(process.env.QDRANT_LEXICAL_LIMIT || '3', 10);
    const denseIds = new Set(rankedHits.map((h) => h.id));
    try {
      const lex = await bm25LexicalSearch(sync.client, sync.collectionName, query, lexLimit, {
        logger: (event) => {
          if (event && event.kind === 'lexical-skipped') {
            console.error(`[qdrant] bm25 lexical search skipped: ${event.reason}`);
          }
        },
      });
      if (!lex.skipped) {
        let added = 0;
        for (const lp of lex.points) {
          if (!denseIds.has(lp.id)) {
            rankedHits.push({ id: lp.id, payload: lp.payload, score: lp.norm });
            added += 1;
          }
          // Carry BM25 for NEW ids only — never clobber the dense re-score contribution.
          if (!bm25Map.has(lp.id)) bm25Map.set(lp.id, lp.norm);
        }
        if (process.env.GSD_QDRANT_VERBOSE === '1') {
          console.error(`[qdrant] bm25 lexical union: +${added} identifier-bearing (lexical intent)`);
        }
      }
    } catch (err) {
      console.error(`[qdrant] bm25 lexical search skipped: ${err && err.message ? err.message : 'unknown error'}`);
    }
  }

  // Carry the point id so applyBm25Boost can look up the normalized BM25 contribution.
  let rankedResults = rankedHits.map(hit => ({ ...hit.payload, score: hit.score, _query: query, id: hit.id }));
  applyRecencyBoost(rankedResults, 30, query);
  applySymbolBoost(rankedResults, query);
  // Never-subtractive BM25 boost (mirrors the composite bm25Term, bounded +0.10).
  applyBm25Boost(rankedResults, bm25Map);

  const ranked = rankedResults
    .sort((a, b) => b.score - a.score)
    .slice(0, LIMIT);

  // Grow each found chunk to its real adjacent chunks plus head/tail AFTER final
  // slice/dedup, immediately before the budget arbiter. Degradation is visible
  // (expansion: partial / expansion: failed) and never fatal; table, pattern and
  // related-docs paths keep using the ORIGINAL found list `ranked`.
  const logger = (event) => {
    if (process.env.GSD_QDRANT_VERBOSE === '1') console.error('[expansion] ' + JSON.stringify(event));
  };
  const expanded = await expandFlatResults(ranked, { client: sync.client, collection: sync.collectionName, fullFileContext: true, logger });

  const { results: formattedResults, trimmedInfo, totalTokens, coverage } = formatResultsForOutput(expanded, { maxTokens: 4000 });

  // Detect patterns across all ranked results
  const topPatterns = getTopPatterns(ranked);

  // Format and output as markdown table
  try {
    const tableOutput = formatResultsForTable(ranked, topPatterns);

    // Add related concepts and documentation section
    try {
      const concepts = await findRelatedConcepts(sync, sync.collectionName, query, ranked);
      const relatedDocs = await findRelatedDocs(sync, sync.collectionName, ranked);
      const conceptsSection = formatConceptsSection(concepts, relatedDocs);
      if (conceptsSection) {
        tableOutput.footers += conceptsSection;
      }
    } catch (conceptsErr) {
      // Silent failure — concepts section omitted
    }

    console.log(tableOutput.header + tableOutput.table + tableOutput.footers);
  } catch (tableErr) {
    // Silent failure
  }

  // Print the expanded context as a markdown content section ONLY on --show-content.
  // Default CLI output stays terse (table + correlated index); the agent receives real
  // chunk content through MCP auto_retrieve, so the CLI dump is opt-in (R008).
  if (!showContent) {
    await triggerLazySync(sync, { collectionName, args });
    return;
  }
  try {
    let section = '';
    if (coverage && coverage.length > 0) {
      const covLines = coverage.map((c) => {
        const state = c.complete ? 'COMPLETE — all chunks whole' : `PARTIAL — ${c.fullChunks}/${c.totalChunks} chunks whole, ${c.slicedChunks} sliced/cut`;
        return `- ${c.source}: ${state} (presented chunks ${c.presentedChunks.map((i) => i + 1).join('+') || '—'})`;
      });
      section += '### File coverage\n' + covLines.join('\n') + '\n\n';
    }
    for (const r of formattedResults) {
      if (!r) continue;
      const content = r.content;
      if (!content) continue; // guard falsy content
      const source = r.source || '—';
      let title = `### ${source}`;
      const ci = Number(r.chunkIndex);
      const tc = Number(r.totalChunks);
      if (Number.isInteger(ci) && Number.isInteger(tc) && tc >= 1 && ci >= 0 && ci < tc) {
        title += ` [chunk ${ci + 1}/${tc}]`;
      }
      if (r.truncated === true) title += ' (interior truncated — ask again for the rest)';
      const fence = r.language ? '```' + r.language : '```';
      section += title + '\n\n' + fence + '\n' + content + '\n```\n\n';
    }
    if (section) console.log(section);
  } catch (contentErr) {
    // Silent failure — content section omitted
  }
  await triggerLazySync(sync, { collectionName, args });
}

// ─── Command registry (single source of truth for the help catalog — D010) ─
// Each entry lists ONLY flags that actually parse on the CLI for that command
// (see parseCliConfigFlags / resolveCollectionName / resolveQdrantUrl). Chunk
// knobs (--chunk-max/--chunk-overlap) are index-time: they apply to setup and
// sync, not to retrieval (--qdrant-url applies wherever resolveQdrantUrl runs).
const COMMAND_REGISTRY = [
  { title: 'Setup and lifecycle', commands: [
    { cmd: 'setup', usage: 'setup [--project <path>] [--collection <name>] [--force] [--qdrant-url <url>] [--quantization turbo|none] [--turbo-bits bits8|bits4] [--chunk-max <n>] [--chunk-overlap <n>]',
      flags: ['--project', '--collection', '--force', '--qdrant-url', '--quantization', '--turbo-bits', '--chunk-max', '--chunk-overlap'],
      description: 'Configure GSD integration for a project: .mcp.json, MCP registration, knowledge instructions, and initial sync of .gsd docs (--project: target dir — config files and MCP registration are written there)' },
    { cmd: 'migrate', usage: 'migrate [--project <path>]',
      flags: ['--project'],
      description: 'Remove old gsd-qdrant-knowledge/ install directories left by previous versions' },
    { cmd: 'uninstall', usage: 'uninstall [--project <path>] [--collection <name>]',
      flags: ['--project', '--collection'],
      description: 'Remove project artifacts: Qdrant points, MCP registration, sync runtime state (sync-state + sync lock), legacy git hooks, and knowledge instructions' },
  ]},
  { title: 'Indexing and search', commands: [
    { cmd: 'sync', usage: 'sync [--collection <name>] [--qdrant-url <url>] [--quantization turbo|none] [--turbo-bits bits8|bits4] [--chunk-max <n>] [--chunk-overlap <n>]',
      flags: ['--collection', '--qdrant-url', '--quantization', '--turbo-bits', '--chunk-max', '--chunk-overlap'],
      description: 'Re-index GSD project documents into the collection: delete old points, re-embed current docs' },
    { cmd: 'context', usage: 'context <query> [--show-content] [--collection <name>] [--qdrant-url <url>]',
      flags: ['--show-content', '--collection', '--qdrant-url'],
      description: 'Build search context for a query; prints the results table + correlated-file index (add --show-content for expanded chunk dumps)' },
  ]},
  { title: 'Inspection', commands: [
    { cmd: 'status', usage: 'status [--collection <name>] [--qdrant-url <url>]',
      flags: ['--collection', '--qdrant-url'],
      description: 'Show Qdrant collection stats, server reachability, and MCP registration status' },
  ]},
  { title: 'Collections', commands: [
    { cmd: 'delete', usage: 'delete <collection-name> [--qdrant-url <url>]',
      flags: ['--qdrant-url'],
      description: 'Delete a Qdrant collection (irreversible; asks for confirmation)' },
  ]},
]

function printHelpCatalog() {
  const out = []
  out.push(colorize(`${CLI_NAME} — GSD project knowledge via a local Qdrant collection`, ANSI.bold + ANSI.cyan))
  out.push(dim('Usage: gsd-qdrant-knowledge <command> [options]   (no command = setup)'))
  out.push('')
  for (const group of COMMAND_REGISTRY) {
    out.push(title(group.title))
    for (const entry of group.commands) {
      out.push('  ' + colorize(entry.cmd.padEnd(10), ANSI.bold + ANSI.green) + '  ' + colorize(entry.usage, ANSI.cyan) + dim('  — ') + entry.description)
    }
    out.push('')
  }
  out.push(title('Options'))
  out.push('  ' + colorize('--version, -v', ANSI.bold + ANSI.green) + '   Print the tool version and exit')
  out.push('  ' + colorize('--help, -h', ANSI.bold + ANSI.green) + '      Print this command catalog and exit')
  out.push('  ' + colorize('--verbose', ANSI.bold + ANSI.green) + '         Extra diagnostic logging (same as GSD_QDRANT_VERBOSE=1)')
  out.push('')
  out.push(title('Storage flags (two different things)'))
  out.push('  ' + colorize('--project <path>', ANSI.bold + ANSI.green) + '  setup/uninstall/migrate only: the project DIRECTORY the command acts')
  out.push('                          on (default: cwd). setup writes .mcp.json + root AGENTS.md')
  out.push('                          there and indexes it (its basename tags every point as')
  out.push('                          project_id); uninstall/migrate remove artifacts there. Run')
  out.push('                          sync/context/status/delete from inside the project — they read')
  out.push('                          config from cwd/.mcp.json.')
  out.push('  ' + colorize('--collection <name>', ANSI.bold + ANSI.green) + ' WHERE points live in Qdrant. setup writes COLLECTION_NAME into')
  out.push('                          .mcp.json; sync/context/status/uninstall/delete READ it (the flag')
  out.push('                          overrides only that run). Many projects can share one collection —')
  out.push('                          points stay separated by project_id. Default: gsd_memory.')
  out.push('')
  out.push(title('Environment'))
  out.push('  ' + colorize('GSD_QDRANT_VERBOSE=true', ANSI.bold + ANSI.green) + '   Extra diagnostic logging (verbose mode)')
  out.push('  ' + colorize('QDRANT_URL="..."', ANSI.bold + ANSI.green) + '          Qdrant endpoint used by setup/sync/status (default: ' + DEFAULT_QDRANT_URL + ')')
  out.push('  ' + colorize('COLLECTION_NAME="..."', ANSI.bold + ANSI.green) + '      Collection fallback when .mcp.json is absent')
  console.log(out.join('\n'))
}

// ─── Main ────────────────────────────────────────────────────────────

async function main() {
  const rawArgs = process.argv.slice(2);
  const { positional, args } = parseArgs(rawArgs);
  const command = positional[0];

  // Help intercept — must precede every side effect. parseArgs consumes '--help'
  // as a flag, so args['help'] is checked alongside the literal positional forms.
  if (command === '--help' || command === '-h' || args['help']) {
    printHelpCatalog();
    process.exit(0);
  }

  if (args['version'] || args['v'] || command === '--version' || command === '-v') {
    const pkgPath = findFileInCliRoot('package.json');
    if (!pkgPath) {
      console.error('❌ Cannot find package.json. Is this package installed correctly?');
      process.exit(1);
    }
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    console.log(`gsd-qdrant-knowledge v${pkg.version}`);
    process.exit(0);
  }

  if (command === 'setup') {
    setupProject();
    return;
  }

  if (command === 'migrate') {
    migrateProject();
    return;
  }

  if (command === 'uninstall') {
    await uninstallProjectArtifacts();
    await removeFromGitignore(resolveTargetRoot(parseArgs(process.argv)), `${OLD_TOOL_DIR_NAME}/`);
    console.log('\n' + ok('✅ Uninstall complete'));
    return;
  }

  if (command === 'sync') {
    await runSync();
    return;
  }

  if (command === 'context') {
    await runContext(positional[1] || '');
    return;
  }

  if (command === 'status') {
    await showStatus();
    return;
  }

  if (command === 'delete') {
    const collectionName = positional[1];
    if (!collectionName) {
      console.log('Usage: gsd-qdrant-knowledge delete <collection-name>');
      return;
    }
    await deleteCollection(collectionName);
    return;
  } else if (!command) {
    // Backward-compatible default: no command still means setup.
    setupProject();
  } else {
    console.log(`Unknown command '${command}'`);
    console.log("Run 'gsd-qdrant-knowledge --help' for the full command catalog.");
    printHelpCatalog();
    process.exit(1);
  }
}

main();
