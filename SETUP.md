# SETUP

Guida rapida al setup della CLI e di Qdrant.

> **Panoramica completa del tool e delle features:** [README.md](README.md)

---

## 1. Installa la CLI

Da npm (globale):

```bash
npm install -g gsd-qdrant-knowledge
```

Oppure locale in un progetto:

```bash
npm install gsd-qdrant-knowledge
```

Verifica:

```bash
gsd-qdrant-knowledge --version
```

> **Nota:** La CLI va installata una volta sola sul sistema. Non va copiata dentro i progetti.

## 2. Avvia Qdrant

Qdrant deve essere in esecuzione su `localhost:6333`.

### Docker (consigliato)

```bash
docker run -d \
  --name qdrant \
  -p 6333:6333 -p 6334:6334 \
  qdrant/qdrant
```

Verifica: `curl http://localhost:6333/healthz` → `"healthz check passed"`

Dashboard: `http://localhost:6333/dashboard`

### Installazione standalone

Scarica il binary da [GitHub releases](https://github.com/qdrant/qdrant/releases) e lancialo:

```bash
./qdrant --config config.yaml
```

## 3. Setup nel progetto

Esegui nella root del progetto che vuoi integrare:

```bash
gsd-qdrant-knowledge setup
```

**Prima esecuzione** (nessun `.mcp.json`):

- crea `.mcp.json` con configurazione del server MCP (`gsd-qdrant`)
- installa l'hook `.git/hooks/post-commit` per auto-sync
- crea `.gsd/KNOWLEDGE.md` con istruzioni per l'agent (se non esiste)
- esegue la sincronizzazione iniziale di `.gsd/` e codice sorgente

**Progetto già configurato** (`.mcp.json` esistente):

```bash
gsd-qdrant-knowledge setup
# ❌ Project already configured with GSD-Qdrant.
#    To change collection, run: gsd-qdrant-knowledge setup --collection <nome>
#    To force re-setup, run: gsd-qdrant-knowledge setup --force
```

**Cambiare collection** (senza rifare il sync):

```bash
gsd-qdrant-knowledge setup --collection nuova_collezione
# 📝 Updated .mcp.json: COLLECTION_NAME = nuova_collezione
# ℹ️  Collection changed. Run `gsd-qdrant-knowledge sync` to re-index.
```

**Forzare re-setup** (sovrascrive tutto + sync):

```bash
gsd-qdrant-knowledge setup --force
```

### Migrazione da v2.3.1

Se hai già installato una versione precedente (con la cartella `gsd-qdrant-knowledge/` copiata nel progetto):

```bash
gsd-qdrant-knowledge migrate
```

Questo rimuove la vecchia cartella, pulisce `.gitignore` e suggerisce di lanciare `setup`.

## 4. Verifica rapida

Verifica MCP nel progetto:

```bash
cat .mcp.json
```

Dovresti vedere il server `gsd-qdrant` con command, args e env configurati.

## 5. Configurazione

Il CLI e il MCP server usano variabili separate, configurate in posti diversi.

### CLI (`gsd-qdrant-knowledge`)

Configurazione tramite **flag da riga di comando** — nessun file necessario.

**Esempio — set up con TurboQuant a 2 bit:**

```bash
gsd-qdrant-knowledge setup --turbo-bits bits2
```

**Esempio — Qdrant su remoto:**

```bash
gsd-qdrant-knowledge setup --qdrant-url http://remote-server:6333
```

**Esempio — Qdrant remoto + collection personalizzata:**

```bash
gsd-qdrant-knowledge setup --qdrant-url http://remoto:6333 --collection my_project
```

Questo scrive nel `.mcp.json`:

```json
"env": {
  "QDRANT_URL": "http://remoto:6333",
  "COLLECTION_NAME": "my_project",
  "VECTOR_NAME": "bge-m3-1024"
}
```

#### Flag CLI

| Flag              | Default                 | Descrizione                                   |
| ----------------- | ----------------------- | --------------------------------------------- |
| `--qdrant-url`    | `http://localhost:6333` | URL server Qdrant                             |
| `--collection`    | `gsd_memory`            | Nome collection                               |
| `--turbo-bits`    | `bits4`                 | Bits TQ: `bits4`, `bits2`, `bits1_5`, `bits1` |
| `--quantization`  | `turbo`                 | `turbo` o `none`                              |
| `--chunk-max`     | `1500`                  | Max chars per chunk                           |
| `--chunk-overlap` | `200`                   | Overlap tra chunk                             |
| `--verbose`       | —                       | Log dettagliati                               |

> **Valori fissi (non modificabili):**
>
> - Vettore: `bge-m3-1024` (1024 dimensioni)
> - Modello embedding: `Xenova/bge-m3`
> - Distanza: `Cosine`

#### Supporto flag per comando

| Flag              | `setup` | `sync` | `context` | `status` | `delete` | `uninstall` |
| ----------------- | ------- | ------ | --------- | -------- | -------- | ----------- |
| `--collection`    | ✅      | ✅     | ✅        | ✅       | ✅       | ✅          |
| `--qdrant-url`    | ✅      | ✅     | ✅        | —        | —        | —           |
| `--turbo-bits`    | ✅      | —      | —         | —        | —        | —           |
| `--quantization`  | ✅      | —      | —         | —        | —        | —           |
| `--chunk-max`     | ✅      | —      | —         | —        | —        | —           |
| `--chunk-overlap` | ✅      | —      | —         | —        | —        | —           |

### Relazione CLI → MCP Server

I flag `--qdrant-url` e `--collection` del `setup` determinano i valori che il MCP server userà per connettersi a Qdrant:

| Flag CLI       | Variabile MCP     | Dove si vede                                              |
| -------------- | ----------------- | --------------------------------------------------------- |
| `--qdrant-url` | `QDRANT_URL`      | `.mcp.json` → `mcpServers.gsd-qdrant.env.QDRANT_URL`      |
| `--collection` | `COLLECTION_NAME` | `.mcp.json` → `mcpServers.gsd-qdrant.env.COLLECTION_NAME` |

**Esempio:**

```bash
# Setup con Qdrant remoto e collection personalizzata
gsd-qdrant-knowledge setup --qdrant-url http://remoto:6333 --collection my_project
```

Questo crea nel `.mcp.json`:

```json
"env": {
  "QDRANT_URL": "http://remoto:6333",
  "COLLECTION_NAME": "my_project",
  "VECTOR_NAME": "bge-m3-1024"
}
```

L'agente (Claude Code, Cursor, ecc.) usa queste variabili per connettersi a Qdrant tramite il MCP server.

**Se non specifichi flag:** il setup usa i default `http://localhost:6333` e `gsd_memory`, che vengono scritti nel `.mcp.json` `env`.

### Quale comando modifica COLLECTION_NAME?

**Solo `setup`** scrive nel `.mcp.json` e quindi modifica `COLLECTION_NAME`.

Gli altri comandi (`sync`, `context`, `status`, `delete`, `uninstall`) **leggono** `COLLECTION_NAME` da `.mcp.json` ma non lo modificano.

**Per cambiare la collection persistente:**

```bash
# Aggiorna solo .mcp.json (senza sync)
gsd-qdrant-knowledge setup --collection nuova_collezione

# Poi, se vuoi re-indicizzare
gsd-qdrant-knowledge sync
```

**Per cambiare anche l'URL di Qdrant:**

```bash
gsd-qdrant-knowledge setup --qdrant-url http://remoto:6333 --collection nuova_collezione
```

#### Comandi CLI

| Comando                                | Descrizione                              |
| -------------------------------------- | ---------------------------------------- |
| `gsd-qdrant-knowledge setup [flags]`   | Setup progetto + indicizzazione iniziale |
| `gsd-qdrant-knowledge sync`            | Ricalcola embedding dei file modificati  |
| `gsd-qdrant-knowledge context <query>` | Cerca nella knowledge                    |
| `gsd-qdrant-knowledge status`          | Stato collection, server, MCP server     |
| `gsd-qdrant-knowledge delete <nome>`   | Elimina una collection                   |
| `gsd-qdrant-knowledge migrate`         | Migra da vecchia installazione           |
| `gsd-qdrant-knowledge uninstall`       | Rimuove artifact dal progetto            |
| `gsd-qdrant-knowledge --version`       | Mostra versione                          |

**Esempio `status`:**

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

**Esempio `delete`:**

```bash
gsd-qdrant-knowledge delete old_collection
```

### TurboQuant (Qdrant 1.18+)

La quantizzazione TurboQuant è **abilitata di default**. Offre:

- **~8x compression** vs F32 (doppia della scalar quantization)
- **Recall 95,6%** (misurato su 39.853 punti, quasi invariata rispetto a F32)
- **Velocità simile** alla scalar quantization
- **Funziona con qualsiasi embedding model** (non serve distribuzione centrata)

Per disabilitare: `QDRANT_QUANTIZATION=none`

> **Nota:** Abilitare TurboQuant su una collection esistente richiede un **full re-index**. Il tool lo fa automaticamente al prossimo sync.

## Cache del modello embedding

Il modello `bge-m3` (~1.4 GB) viene scaricato automaticamente durante `npm install` (postinstall hook) nella cache HuggingFace:

```
# Windows
C:\Users\<Utente>\.cache\huggingface\hub\Xenova\bge-m3

# macOS / Linux
~/.cache/huggingface/hub/Xenova/bge-m3
```

Questo modello è **condiviso** con altri tool che usano `@xenova/transformers`. Non viene rimosso durante `gsd-qdrant-knowledge uninstall` — se vuoi liberare spazio, cancella manualmente la directory.

## Architettura

```
Sistema (installato una volta via npm):
├── gsd-qdrant-knowledge  (CLI — bin entry)
└── gsd-qdrant-mcp        (MCP server — bin entry)

Progetto (config minimi, zero JS):
├── .mcp.json             (configurazione MCP — punta al server)
├── .git/hooks/post-commit (hook auto-sync)
└── .gsd/
    ├── KNOWLEDGE.md       (istruzioni agent)
    └── .qdrant-sync-state.json (stato sync locale)
```

---

**Link utili:** [README](README.md) · [Changelog](CHANGELOG.md)
