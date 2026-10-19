#!/usr/bin/env node

/**
 * GSD + Qdrant CLI - Main entry point (v2.3.2+)
 *
 * Architecture:
 * - Installed globally or locally via npm (bin entries)
 * - Project setup creates ONLY config files (.mcp.json, hooks, .gsd/KNOWLEDGE.md)
 * - NO JavaScript files are copied into the project
 */

const { spawnSync } = require('child_process');
const readline = require('readline');
const fs = require('fs');
const { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, unlinkSync } = fs;
const { join, dirname, basename } = require('path');

const PROJECT_ROOT = process.cwd();
const DEFAULT_QDRANT_URL = 'http://localhost:6333';
const OLD_TOOL_DIR_NAME = 'gsd-qdrant-knowledge';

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
    QDRANT_TURBO_BITS: cliArgs['turbo-bits'] || process.env.QDRANT_TURBO_BITS || 'bits4',
    QDRANT_CHUNK_MAX: cliArgs['chunk-max'] || process.env.QDRANT_CHUNK_MAX || '1500',
    QDRANT_CHUNK_OVERLAP: cliArgs['chunk-overlap'] || process.env.QDRANT_CHUNK_OVERLAP || '0', // guard lines at forced edges only (R004)
    GSD_QDRANT_VERBOSE: cliArgs['verbose'] ? '1' : (process.env.GSD_QDRANT_VERBOSE || ''),
  };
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
  console.log('🚀 GSD + Qdrant — Project Setup\n');

  const { positional, args } = parseArgs(process.argv);
  const config = parseCliConfigFlags(args);
  const mcpCommand = getMcpServerCommand();

  // 1. Check for old installation artifacts
  const oldToolDir = join(PROJECT_ROOT, OLD_TOOL_DIR_NAME);
  if (existsSync(oldToolDir)) {
    console.warn(`⚠️  Found old ${OLD_TOOL_DIR_NAME}/ directory.`);
    console.warn('   This is no longer used. Run `gsd-qdrant-knowledge migrate` to clean it up.');
    console.warn('   Continuing with new setup...\n');
  }

  // 2. Check if .mcp.json already configured
  const mcpJsonPath = join(PROJECT_ROOT, '.mcp.json');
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
      console.log('❌ Project already configured with GSD-Qdrant.');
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
          env.QDRANT_TURBO_BITS = config.QDRANT_TURBO_BITS || 'bits4';
        }
        console.log(`📝 Collection '${collectionFlag}' not found. Using CLI defaults.`);
      }

      const desiredServerConfig = {
        command: mcpCommand.command,
        args: [...(mcpCommand.args || []), '--project', PROJECT_ROOT],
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
      env.QDRANT_TURBO_BITS = config.QDRANT_TURBO_BITS || 'bits4';
    }
    console.log(`📝 Collection '${config.COLLECTION_NAME}' not found. Using CLI defaults.`);
  }

  const desiredServerConfig = {
    command: mcpCommand.command,
    args: [...(mcpCommand.args || []), '--project', PROJECT_ROOT],
    env,
  };

  mcpServers['gsd-qdrant'] = desiredServerConfig;
  existingMcp.mcpServers = mcpServers;
  writeJsonFile(mcpJsonPath, existingMcp);
  console.log('📝 Created/Updated: .mcp.json');

  // 3. Install post-commit hook
  installPostCommitHook();

  // 4. Create .gsd/KNOWLEDGE.md if not exists
  const knowledgePath = join(PROJECT_ROOT, '.gsd', 'KNOWLEDGE.md');
  if (!existsSync(knowledgePath)) {
    mkdirSync(dirname(knowledgePath), { recursive: true });
    const pkgPath = findFileInCliRoot('package.json');
    const pkg = pkgPath ? JSON.parse(readFileSync(pkgPath, 'utf8')) : { version: '2.3.2' };

    const knowledgeContent = `# Project Knowledge

Append-only register of project-specific rules, patterns, and lessons learned.
Agents read this before every unit. Add entries when you discover something worth remembering.
## Cross-Project Knowledge Retrieval (Qdrant)

GSD-Qdrant is installed. Use \`auto_retrieve\` (via \`gsd-qdrant\` MCP server) to query cross-project knowledge.

### When to use

**Use \`auto_retrieve\` for:**
- Library/framework/component questions, API usage, design patterns
- When local search returns nothing or the topic might exist in other GSD projects

### How to call

\`\`\`
auto_retrieve(task: "your task description", limit: 3)
\`\`\`

Content is included by default; set \`includeContent: false\` to receive summaries only (cheaper, less useful).

### Query tips

Before calling, distill your question into **2-4 keywords** (concrete nouns/verbs, no filler).

1. **Keep exact identifiers** — function/class/library names, file paths as-is
2. **Strip conversational framing** — remove questions, polite words, fillers
3. **Include all topics** — list distinct concepts, drop connecting words
4. **Any language works** — bge-m3 is multilingual; keep terms in their original language

### Notes

- Results ranked by semantic relevance + cross-project boost
- MCP server configured in \`.mcp.json\` as \`gsd-qdrant\`
`;
    writeFileSync(knowledgePath, knowledgeContent, 'utf8');
    console.log('📝 Created: .gsd/KNOWLEDGE.md');
  } else {
    // Ensure the Qdrant section is present (version-aware update)
    const instructionsScript = findFileInCliRoot('knowledge-instructions.js');
    if (existsSync(instructionsScript)) {
      try {
        const { ensureKnowledgeInstructions } = require(instructionsScript);
        ensureKnowledgeInstructions({ cwd: PROJECT_ROOT });
      } catch (err) {
        console.warn('⚠️  Knowledge instructions update failed:', err.message);
      }
    }
  }

  // 5. Check dependencies
  if (!existsSync(join(PROJECT_ROOT, 'package.json'))) {
    console.error('❌ No package.json found. Are you in a Node.js project?');
    process.exit(1);
  }

  console.log(`📁 Project: ${basename(PROJECT_ROOT)}`);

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
    const sync = new GSDKnowledgeSync(config);
    // Override project root if --project was passed
    if (process.argv.includes('--project')) {
      const projIdx = process.argv.indexOf('--project');
      sync.projectName = basename(process.argv[projIdx + 1]);
    }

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
    const summary = await sync.syncToGsdMemory();
    console.log(`✅ Initial sync complete! Indexed: ${summary.total}`);
    console.log('\n✅ Setup complete. Use `gsd-qdrant-knowledge context <query>` to search.');
  } catch (syncErr) {
    console.error('\n❌ Initial sync failed.');
    console.error('   Error:', syncErr.message);
    console.error('   Make sure QDrant is running and the collection exists.');
    process.exit(1);
  }
}

// ─── Migrate command (cleanup old installation) ──────────────────────

function migrateProject() {
  console.log('🔄 GSD + Qdrant — Migration\n');

  const oldToolDir = join(PROJECT_ROOT, OLD_TOOL_DIR_NAME);
  if (!existsSync(oldToolDir)) {
    console.log('ℹ️  No old installation found. Nothing to migrate.');
    return;
  }

  console.log(`🧹 Removing old ${OLD_TOOL_DIR_NAME}/ directory...`);
  rmSync(oldToolDir, { recursive: true, force: true });
  console.log(`✅ Removed: ${OLD_TOOL_DIR_NAME}/`);

  // Clean up .gitignore entry
  removeFromGitignore(PROJECT_ROOT, `${OLD_TOOL_DIR_NAME}/`);

  // Clean up old MCP config if it exists in the old directory
  const oldMcpPath = join(oldToolDir, 'mcp.json'); // already deleted, but just in case
  // Clean up old root .mcp.json registration (will be recreated by setup)
  removeRootMcpRegistration();

  console.log('\n✅ Migration complete. Run `gsd-qdrant-knowledge setup` to configure the new architecture.');
}

// ─── Uninstall command ───────────────────────────────────────────────

async function uninstallProjectArtifacts() {
  // Step 1: Clean up Qdrant collection
  const { args } = parseArgs(process.argv);
  const collectionName = resolveCollectionName(args);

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
  removeRootMcpRegistration();

  const hooksDir = join(PROJECT_ROOT, '.git', 'hooks');
  if (existsSync(hooksDir)) {
    for (const hook of ['post-commit.sh', 'post-commit.bat', 'post-commit.ps1']) {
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
  if (existsSync(join(PROJECT_ROOT, OLD_TOOL_DIR_NAME))) {
    rmSync(join(PROJECT_ROOT, OLD_TOOL_DIR_NAME), { recursive: true, force: true });
    console.log(`🧹 Removed: ${OLD_TOOL_DIR_NAME}/`);
  }

  // Remove auto-retrieve instructions
  const instructionsScript = findFileInCliRoot('knowledge-instructions.js');
  if (existsSync(instructionsScript)) {
    try {
      const { removeKnowledgeInstructions } = require(instructionsScript);
      removeKnowledgeInstructions({ cwd: PROJECT_ROOT });
    } catch (err) {
      console.warn('⚠️  Knowledge instructions cleanup failed:', err.message);
    }
  }

  // Note about the embedding model cache
  const home = process.env.HOME || process.env.USERPROFILE || '.';
  const modelCachePath = join(home, '.cache', 'huggingface', 'hub', 'Xenova', 'bge-m3');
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
  console.log('🔍 GSD-Qdrant — Status\n');

  const { args } = parseArgs(process.argv);
  const collectionName = resolveCollectionName(args);
  const qdrantUrl = resolveQdrantUrl(args);

  const templatePath = findFileInCliRoot('gsd-qdrant-template.js');
  if (!templatePath) {
    console.log('❌ Template not found');
    return;
  }

  const { GSDKnowledgeSync } = require(templatePath);
  const sync = new GSDKnowledgeSync({ QDRANT_URL: qdrantUrl });

  // ── Collection status (project-specific) ──
  if (collectionName) {
    try {
      const count = await sync.client.count(collectionName);
      const info = await sync.client.getCollection(collectionName);

      console.log('Collection:');
      console.log(`  Name       : ${collectionName}`);
      console.log(`  Points     : ${count.count || count.total || 0}`);

      // Named vectors config
      const vectorsConfig = info?.config?.params?.vectors;
      if (vectorsConfig && typeof vectorsConfig === 'object') {
        const vecConfig = vectorsConfig[Object.keys(vectorsConfig)[0]];
        if (vecConfig) {
          console.log(`  Vectors    : ${vecConfig.size || 'N/A'}`);
          console.log(`  Distance   : ${(vecConfig.distance || 'N/A').toUpperCase()}`);
        }
      }

      console.log(`  Shards     : ${info?.shards_count || info?.number_of_shards || 1}`);

      // Quantization
      const quantConfig = info?.config?.quantization_config;
      if (quantConfig?.turbo) {
        const compMap = { bits4: '8x', bits2: '16x', bits1_5: '24x', bits1: '32x' };
        const comp = compMap[quantConfig.turbo.bits] || 'N/A';
        console.log(`  Quantization: Turbo (${quantConfig.turbo.bits}, ${comp})`);
      } else if (quantConfig?.scalar) {
        console.log(`  Quantization: Scalar (${quantConfig.scalar.type || 'unknown'})`);
      } else {
        console.log(`  Quantization: none`);
      }

      // Segments
      const segments = info?.segments || {};
      const segmentEntries = Object.entries(segments);
      if (segmentEntries.length > 0) {
        console.log('\n  Segments:');
        for (const [type, seg] of segmentEntries) {
          console.log(`    ${type}: ${seg.vector_data?.points_count || 0} points`);
        }
      }
    } catch (err) {
      console.log(`❌ Collection not found or error: ${err.message}`);
    }
  } else {
    console.log('No project setup found. Run `gsd-qdrant-knowledge setup` to initialize.');
  }

  // ── Server status ──
  try {
    const allCollections = await sync.client.getCollections();
    const collections = allCollections?.collections || [];

    console.log(`\nServer:`);
    console.log(`  URL        : ${qdrantUrl}`);

    if (collections.length > 0) {
      console.log(`\n  Collections (${collections.length}):`);
      for (const col of collections) {
        const name = col.name || col;
        const count = await sync.client.count(name).catch(() => ({ count: 0 }));
        console.log(`    ${name}: ${count.count || 0} points`);
      }
    } else {
      console.log(`\n  Collections (0)`);
    }
  } catch (err) {
    console.log(`\n❌ Server connection failed: ${err.message}`);
  }

  // ── MCP config ──
  const hasMcpServer = collectionName !== null;
  if (hasMcpServer) {
    console.log(`\nMCP Server: configured`);
  } else {
    console.log(`\nMCP Server: not configured`);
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

function removeRootMcpRegistration() {
  const rootMcpPath = join(PROJECT_ROOT, '.mcp.json');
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

// ─── Post-commit hook installer ──────────────────────────────────────

function installPostCommitHook() {
  const hooksDir = join(PROJECT_ROOT, '.git', 'hooks');
  if (!existsSync(hooksDir)) return;

  const isWindows = process.platform === 'win32';
  const hookName = isWindows ? 'post-commit.bat' : 'post-commit.sh';
  const hookPath = join(hooksDir, hookName);

  const templates = [
    join(__dirname, 'hooks', hookName),
    join(dirname(__dirname), 'src', 'hooks', hookName),
  ];

  let hookContent = null;
  for (const t of templates) {
    if (existsSync(t)) {
      hookContent = readFileSync(t, 'utf8');
      break;
    }
  }

  if (!hookContent) return;

  try {
    const existing = readFileSync(hookPath, 'utf8');
    if (existing === hookContent) return;
  } catch (_) {}

  writeFileSync(hookPath, hookContent, { mode: isWindows ? undefined : 0o755 });
  console.log(`📝 Post-commit hook installed (${hookName})`);
}

// ─── Sync command ────────────────────────────────────────────────────

async function runSync() {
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
    await sync.init();
    const summary = await sync.syncToGsdMemory();
    console.log(`✅ Sync complete: ${summary.total} indexed, ${summary.deleted || 0} orphans deleted`);
  } catch (err) {
    console.error('❌ Sync failed:', err.message);
    process.exit(1);
  }
}

// ─── Context command ─────────────────────────────────────────────────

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
    formatResultsForOutput,
    formatResultsForTable,
    formatConceptsSection,
  } = require(findFileInCliRoot('re-ranking.js') || 'src/re-ranking.js');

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

  // Filter on raw Qdrant score (same as MCP) — boosts applied after for ranking
  const aboveThreshold = hits.filter(h => h.score >= SCORE_THRESHOLD).length;
  let rankedHits = hits.filter(hit => hit.score >= SCORE_THRESHOLD);
  if (rankedHits.length < 2 && totalResults > 0) {
    rankedHits = hits.filter(hit => hit.score >= FALLBACK_THRESHOLD);
  }

  rankedHits = sortChunksByPosition(rankedHits);

  let rankedResults = rankedHits.map(hit => ({ ...hit.payload, score: hit.score, _query: query }));
  applyRecencyBoost(rankedResults, 30, query);
  applySymbolBoost(rankedResults, query);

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

  // Print the expanded context as a markdown content section — the table never
  // shows content, so without this the expanded chunks could never reach an agent.
  // Section order follows formatResultsForOutput result order (found-first,
  // adjacency right after its hit); falsy content is skipped.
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
}

// ─── Command registry (single source of truth for the help catalog — D010) ─
// Each entry carries only flags that actually parse on the CLI; chunk knobs
// (QDRANT_CHUNK_MAX/OVERLAP) are env/config only and are not listed here.
const COMMAND_REGISTRY = [
  { title: 'Setup and lifecycle', commands: [
    { cmd: 'setup', usage: 'setup [--project <path>] [--collection <name>] [--force]',
      flags: ['--project', '--collection', '--force'],
      description: 'Configure GSD integration for a project: .mcp.json, MCP registration, git hooks, knowledge instructions, and initial sync of .gsd docs' },
    { cmd: 'migrate', usage: 'migrate',
      flags: [],
      description: 'Remove old gsd-qdrant-knowledge/ install directories left by previous versions' },
    { cmd: 'uninstall', usage: 'uninstall',
      flags: [],
      description: 'Remove project artifacts: Qdrant points, MCP registration, git hooks, and knowledge instructions' },
  ]},
  { title: 'Indexing and search', commands: [
    { cmd: 'sync', usage: 'sync [--collection <name>]',
      flags: ['--collection'],
      description: 'Re-index GSD project documents into the collection: delete old points, re-embed current docs' },
    { cmd: 'context', usage: 'context <query>',
      flags: [],
      description: 'Build search context for a query against the collection and print matching chunks with expansion' },
  ]},
  { title: 'Inspection', commands: [
    { cmd: 'status', usage: 'status [--collection <name>]',
      flags: ['--collection'],
      description: 'Show Qdrant collection stats, server reachability, and MCP registration status' },
  ]},
  { title: 'Collections', commands: [
    { cmd: 'delete', usage: 'delete <collection-name>',
      flags: [],
      description: 'Delete a Qdrant collection (irreversible; asks for confirmation)' },
  ]},
]

function printHelpCatalog() {
  const out = []
  out.push('gsd-qdrant-knowledge — GSD project knowledge via a local Qdrant collection')
  out.push('Usage: gsd-qdrant-knowledge <command> [options]   (no command = setup)')
  out.push('')
  for (const group of COMMAND_REGISTRY) {
    out.push(group.title)
    for (const entry of group.commands) {
      out.push('  ' + entry.cmd.padEnd(10) + '  ' + entry.usage + '  — ' + entry.description)
    }
    out.push('')
  }
  out.push('Options')
  out.push('  --version, -v   Print the tool version and exit')
  out.push('  --help, -h      Print this command catalog and exit')
  out.push('  GSD_QDRANT_VERBOSE=true   Extra diagnostic logging (verbose mode)')
  out.push('  QDRANT_URL="..."          Qdrant endpoint used by setup/sync/status (default: ' + DEFAULT_QDRANT_URL + ')')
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
    await removeFromGitignore(PROJECT_ROOT, `${OLD_TOOL_DIR_NAME}/`);
    console.log('\n✅ Uninstall complete');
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
