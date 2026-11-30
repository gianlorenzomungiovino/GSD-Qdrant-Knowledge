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
- creates/appends root `AGENTS.md` with auto-retrieve instructions (marker-delimited; preserves any user conventions already in `AGENTS.md`)
- migrates any legacy instructions block out of `.gsd/KNOWLEDGE.md` (older installs wrote it there; gsd-pi owns/regenerates that file)
- runs the initial synchronization of `.gsd/` and source code

Auto-sync is **lazy**: retrieval (`auto_retrieve`/`context`) triggers a guarded delta-sync that runs only when no sync is in flight AND files really changed — no git hooks are installed.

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
        "QDRANT_TURBO_BITS": "bits8"
      }
    }
  }
}
```

**Env fields:**

| Variable              | Default                 | Description                                          |
| --------------------- | ----------------------- | ---------------------------------------------------- |
| `QDRANT_URL`          | `http://localhost:6333` | Qdrant server URL                                    |
| `COLLECTION_NAME`     | `gsd_memory`            | Collection name                                      |
| `VECTOR_NAME`         | `bge-m3-1024`           | Vector name (fixed)                                  |
| `QDRANT_QUANTIZATION` | `turbo`                 | `turbo` or `none`                                    |
| `QDRANT_TURBO_BITS`   | `bits8`                 | TQ bits: `bits8` (default, 4x), `bits4` (opt-in, 8x) |

### CLI flags

CLI flags override `.mcp.json` values only for the duration of the command:

**Example — setup with TurboQuant at 8 bits (opt-in 8x compression):**

```bash
gsd-qdrant-knowledge setup --turbo-bits bits4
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
  "QDRANT_TURBO_BITS": "bits8"
}
```

#### CLI flags reference

| Flag              | Default                 | Supported by                                           |
| ----------------- | ----------------------- | ------------------------------------------------------ |
| `--qdrant-url`    | `http://localhost:6333` | `setup`, `sync`, `context`, `status`, `delete`         |
| `--collection`    | `gsd_memory`            | `setup`, `sync`, `context`, `status`, `uninstall`      |
| `--turbo-bits`    | `bits8`                 | `setup`, `sync` (index-time knobs)                     |
| `--quantization`  | `turbo`                 | `setup`, `sync`                                        |
| `--chunk-max`     | `1500`                  | `setup`, `sync` (index-time knobs)                     |
| `--chunk-overlap` | `0`                     | `setup`, `sync` (index-time knobs)                     |
| `--verbose`       | —                       | `context` diagnostics (same as `GSD_QDRANT_VERBOSE=1`) |
| `--help`, `-h`    | —                       | all commands (prints the grouped catalog, exit 0)      |

> **`--project` vs `--collection` — two different things:**
>
> - `--project <path>` (`setup`, `uninstall`, `migrate`): the **project directory** the command acts on (default: cwd). `setup` writes `.mcp.json` + root `AGENTS.md` **there** and indexes that path — its basename tags every point as `project_id`; `uninstall`/`migrate` remove artifacts from there. `sync`, `context`, `status`, `delete` read config from `.mcp.json` in cwd, so run them from inside the project.
> - `--collection <name>`: **where points live in Qdrant**. Only `setup` persists `COLLECTION_NAME` into `.mcp.json`; `sync`, `context`, `status`, `uninstall` _read_ it, and the flag overrides only that single run. Different projects can share one collection — points stay separated by `project_id`.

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

🔍 GSD-Qdrant-Knowledge — Status

Collection:
  Name       : gsd_memory
  Points     : 224
  Vectors    : 1024
  Distance   : COSINE
  Shards     : 1
  Quantization: Turbo (bits8, 4x)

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

### TurboQuant (Qdrant 1.20+)

TurboQuant quantization is **enabled by default** (`bits8`). It offers:

| Value   | Compression | Recall |
| ------- | ----------- | ------ |
| `bits8` | 4x          | 95.6%  |
| `bits4` | 8x          | 95.6%  |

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
├── AGENTS.md             (auto-retrieve instructions, marker-delimited)
├── .mcp.json             (MCP config — source of truth)
└── .gsd/
    └── .qdrant-sync-state.json (local sync state)
```

---

**Useful links:** [README](README.md) · [Changelog](CHANGELOG.md)
