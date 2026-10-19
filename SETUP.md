# SETUP

Quick setup guide for the CLI and Qdrant.

> **Complete tool overview and features:** [README.md](README.md)

---

## 1. Install the CLI

Globally via npm:

```bash
npm install -g gsd-qdrant-knowledge
```

Or locally in a project:

```bash
npm install gsd-qdrant-knowledge
```

Verify:

```bash
gsd-qdrant-knowledge --version
```

> **Note:** The CLI is installed once on the system. It is not copied into projects.

## 2. Start Qdrant

Qdrant must be running on `localhost:6333`.

### Docker (recommended)

```bash
docker run -d \
  --name qdrant \
  -p 6333:6333 -p 6334:6334 \
  qdrant/qdrant
```

Verify: `curl http://localhost:6333/healthz` → `"healthz check passed"`

Dashboard: `http://localhost:6333/dashboard`

### Standalone installation

Download the binary from [GitHub releases](https://github.com/qdrant/qdrant/releases) and run it:

```bash
./qdrant --config config.yaml
```

## 3. Setup in the project

Run in the root of the project you want to integrate:

```bash
gsd-qdrant-knowledge setup
```

**First run** (no `.mcp.json` exists):

- creates `.mcp.json` with MCP server configuration (`gsd-qdrant`)
- installs the `.git/hooks/post-commit` hook for auto-sync
- creates `.gsd/KNOWLEDGE.md` with agent instructions (if it doesn't exist)
- runs the initial synchronization of `.gsd/` and source code

**Project already configured** (`.mcp.json` exists):

```bash
gsd-qdrant-knowledge setup
# ❌ Project already configured with GSD-Qdrant.
#    To change collection, run: gsd-qdrant-knowledge setup --collection <name>
#    To force re-setup, run: gsd-qdrant-knowledge setup --force
```

**Change collection** (without re-syncing):

```bash
gsd-qdrant-knowledge setup --collection new_collection
# 📝 Updated .mcp.json: COLLECTION_NAME = new_collection
# ℹ️  Collection changed. Run `gsd-qdrant-knowledge sync` to re-index.
```

**Force re-setup** (overwrites everything + sync):

```bash
gsd-qdrant-knowledge setup --force
```

### Migration from v2.3.1

If you have an older installation (with the `gsd-qdrant-knowledge/` folder copied into the project):

```bash
gsd-qdrant-knowledge migrate
```

This removes the old folder, cleans `.gitignore`, and suggests running `setup`.

## 4. Quick verification

Verify MCP in the project:

```bash
cat .mcp.json
```

You should see the `gsd-qdrant` server with command, args, and env configured.

## 5. Configuration

The tool uses `.mcp.json` as the source of truth for configuration. CLI flags override `.mcp.json` values only for the duration of the command.

### `.mcp.json` — source of truth

The `.mcp.json` file contains **all** configuration env vars:

```json
{
  "mcpServers": {
    "gsd-qdrant": {
      "command": "node",
      "args": [
        "path/to/gsd-qdrant-mcp/index.js",
        "--project",
        "/path/to/project"
      ],
      "env": {
        "QDRANT_URL": "http://localhost:6333",
        "COLLECTION_NAME": "my_project",
        "VECTOR_NAME": "bge-m3-1024",
        "QDRANT_QUANTIZATION": "turbo",
        "QDRANT_TURBO_BITS": "bits4"
      }
    }
  }
}
```

**Env fields:**

| Variable              | Default                 | Description                                   |
| --------------------- | ----------------------- | --------------------------------------------- |
| `QDRANT_URL`          | `http://localhost:6333` | Qdrant server URL                             |
| `COLLECTION_NAME`     | `gsd_memory`            | Collection name                               |
| `VECTOR_NAME`         | `bge-m3-1024`           | Vector name (fixed)                           |
| `QDRANT_QUANTIZATION` | `turbo`                 | `turbo` or `none`                             |
| `QDRANT_TURBO_BITS`   | `bits4`                 | TQ bits: `bits4`, `bits2`, `bits1_5`, `bits1` |

### CLI flags

CLI flags override `.mcp.json` values only for the duration of the command:

**Example — setup with TurboQuant at 2 bits:**

```bash
gsd-qdrant-knowledge setup --turbo-bits bits2
```

**Example — remote Qdrant:**

```bash
gsd-qdrant-knowledge setup --qdrant-url http://remote-server:6333
```

**Example — remote Qdrant + custom collection:**

```bash
gsd-qdrant-knowledge setup --qdrant-url http://remote:6333 --collection my_project
```

This writes to `.mcp.json`:

```json
"env": {
  "QDRANT_URL": "http://remote:6333",
  "COLLECTION_NAME": "my_project",
  "VECTOR_NAME": "bge-m3-1024",
  "QDRANT_QUANTIZATION": "turbo",
  "QDRANT_TURBO_BITS": "bits4"
}
```

#### CLI flags reference

| Flag              | Default                 | Supported by                                                |
| ----------------- | ----------------------- | ----------------------------------------------------------- |
| `--qdrant-url`    | `http://localhost:6333` | `setup`, `sync`, `context`, `status`                        |
| `--collection`    | `gsd_memory`            | `setup`, `sync`, `context`, `status`, `delete`, `uninstall` |
| `--turbo-bits`    | `bits4`                 | `setup`                                                     |
| `--quantization`  | `turbo`                 | `setup`                                                     |
| `--chunk-max`     | `1500`                  | `setup`                                                     |
| `--chunk-overlap` | `0`                     | `setup`                                                     |
| `--help`, `-h`    | —                       | all commands (prints the grouped catalog, exit 0)           |

> **Note:** `--chunk-overlap` (and the `QDRANT_CHUNK_OVERLAP` env var) value is **guard LINES**, not character overlap: it is the number of tail lines carried into the start of the next chunk, applied **only at forced split edges** (chunks whose payload marker is `end_boundary: "forced"` — cut at a newline because no true boundary fit within `--chunk-max`). Clean boundaries never carry a guard. The value is capped at 3 lines effective; `0` (the default) means no overlap.

> **Fixed values (not configurable):**
>
> - Vector: `bge-m3-1024` (1024 dimensions)
> - Embedding model: `Xenova/bge-m3`
> - Distance: `Cosine`

### Which command modifies COLLECTION_NAME?

**Only `setup`** writes to `.mcp.json` and thus modifies `COLLECTION_NAME`.

Other commands (`sync`, `context`, `status`, `delete`, `uninstall`) **read** `COLLECTION_NAME` from `.mcp.json` but do not modify it.

**To change the persistent collection:**

```bash
# Update only .mcp.json (no sync)
gsd-qdrant-knowledge setup --collection new_collection

# Then, if you want to re-index
gsd-qdrant-knowledge sync
```

**To also change the Qdrant URL:**

```bash
gsd-qdrant-knowledge setup --qdrant-url http://remote:6333 --collection new_collection
```

#### CLI commands

| Command                                                                         | Description                                         |
| ------------------------------------------------------------------------------- | --------------------------------------------------- |
| `gsd-qdrant-knowledge setup [--project <path>] [--collection <name>] [--force]` | Setup project + initial indexing                    |
| `gsd-qdrant-knowledge sync [--collection <name>]`                               | Re-embed modified files                             |
| `gsd-qdrant-knowledge context <query>`                                          | Semantic search in the knowledge base               |
| `gsd-qdrant-knowledge status [--collection <name>]`                             | Collection, server, and MCP status                  |
| `gsd-qdrant-knowledge delete <collection-name>`                                 | Delete a collection                                 |
| `gsd-qdrant-knowledge migrate`                                                  | Migrate from old installation                       |
| `gsd-qdrant-knowledge uninstall`                                                | Remove artifacts from the project                   |
| `gsd-qdrant-knowledge --version`, `-v`                                          | Show version                                        |
| `gsd-qdrant-knowledge --help`, `-h`                                             | Print the grouped command catalog and exit (exit 0) |

> **Note:** running with **no command** defaults to `setup` (backward-compatible). An unknown command prints `Unknown command '<cmd>'`, points to `--help`, prints the full catalog, and exits with code **1**. The `--help` catalog lists the same seven commands and usages as this table — CLI and MCP share one command registry (`src/cli.js` `COMMAND_REGISTRY`).

**`status` example:**

```bash
gsd-qdrant-knowledge status

🔍 GSD-Qdrant — Status

Collection:
  Name       : gsd_memory
  Points     : 224
  Vectors    : 1024
  Distance   : COSINE
  Shards     : 1
  Quantization: Turbo (bits2, 16x)

  Segments:
    dense: 224 points

Server:
  URL        : http://localhost:6333

  Collections (1):
    gsd_memory: 224 points

MCP Server: configured
```

**`delete` example:**

```bash
gsd-qdrant-knowledge delete old_collection
```

### TurboQuant (Qdrant 1.18+)

TurboQuant quantization is **enabled by default**. It offers:

| Value     | Compression | Recall |
| --------- | ----------- | ------ |
| `bits4`   | 8x          | 95.6%  |
| `bits2`   | 16x         | 95.6%  |
| `bits1_5` | 24x         | ~94.5% |
| `bits1`   | 32x         | ~93.0% |

To disable: `QDRANT_QUANTIZATION=none`

> **Note:** Enabling TurboQuant on an existing collection requires a **full re-index**. The tool does this automatically on the next sync.

## Embedding model cache

The `bge-m3` model (~1.4 GB) is downloaded automatically during `npm install` (postinstall hook) in the HuggingFace cache:

```
# Windows
C:\Users\<User>\.cache\huggingface\hub\Xenova\bge-m3

# macOS / Linux
~/.cache/huggingface/hub/Xenova/bge-m3
```

This model is **shared** with other tools using `@xenova/transformers`. It is not removed during `gsd-qdrant-knowledge uninstall` — to free space, delete the directory manually.

## Testing

The bundled test suite (`npm run test`, node:test files under `test/`) uses **disposable fixture collections named `gsd_test_*`**. These collections are created and deleted on the configured Qdrant server (default `http://localhost:6333`) and **never touch your real collections**. Integration fixtures need a reachable Qdrant server: they pass an explicit collection name and `QDRANT_URL`, and never read `COLLECTION_NAME` from your project's `.mcp.json`.

## Architecture

```
System (installed once via npm):
├── gsd-qdrant-knowledge  (CLI — bin entry)
└── gsd-qdrant-mcp        (MCP server — bin entry)

Project (minimal config, zero JS):
├── .mcp.json             (MCP config — source of truth)
├── .git/hooks/post-commit (auto-sync hook)
└── .gsd/
    ├── KNOWLEDGE.md       (agent instructions)
    └── .qdrant-sync-state.json (local sync state)
```

---

**Useful links:** [README](README.md) · [Changelog](CHANGELOG.md)
