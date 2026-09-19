# Piano: Upgrade Qdrant JS SDK da 1.17.0 a 1.19.0

## Panoramica

| Aspetto           | Prima                             | Dopo                             |
| ----------------- | --------------------------------- | -------------------------------- |
| SDK               | `@qdrant/js-client-rest@^1.17.0`  | `@qdrant/js-client-rest@^1.19.0` |
| Node.js           | `>=18`                            | `>=22`                           |
| Metodi di ricerca | `search()`, `searchPointGroups()` | `query()`, `queryGroups()`       |
| Tipo di ritorno   | `ScoredPoint[]`                   | `{ points: ScoredPoint[] }`      |

## Breaking Changes SDK 1.19.0

- `client.search()` → `client.query()` con `query: { nearest: { name, vector } }`
- `client.searchPointGroups()` → `client.queryGroups()` con `query: { nearest: { name, vector } }`
- Ritorno: `{ points: [...] }` invece di array nudo
- Node.js minimo: 22.0.0

## Metodi NON modificati

- `client.upsert()` — nessun breaking change
- `client.delete()` — nessun breaking change
- `client.createCollection()` — nessun breaking change
- `client.getCollectionInfo()` — nessun breaking change

---

## S01: Aggiornamento package.json

### `package.json` (root)

```diff
- "@qdrant/js-client-rest": "^1.17.0",
+ "@qdrant/js-client-rest": "^1.19.0",
- "node": ">=18"
+ "node": ">=22"
```

### `src/gsd-qdrant-mcp/package.json`

```diff
- "@qdrant/js-client-rest": "^1.17.0",
+ "@qdrant/js-client-rest": "^1.19.0",
```

---

## S02: Migrazione `src/gsd-qdrant-template.js`

### Pattern A — Righe 365-375 (search con prefetch)

**Prima:**

```js
hits = await this.client.search(this.collectionName, {
  vector: { name: this.vectorName, vector },
  prefetch: {
    query: { name: this.vectorName, vector },
    limit: prefetchLimit,
  },
  limit: Math.min(limit * 2, prefetchLimit),
  with_payload: true,
  with_vector: false,
});
```

**Dopo:**

```js
const prefetchResult = await this.client.query(this.collectionName, {
  prefetch: {
    query: { nearest: { name: this.vectorName, vector } },
    limit: prefetchLimit,
  },
  query: { nearest: { name: this.vectorName, vector } },
  limit: Math.min(limit * 2, prefetchLimit),
  with_payload: true,
  with_vector: false,
});
hits = prefetchResult.points;
```

### Pattern B — Righe 380-386 (fallback plain search)

**Prima:**

```js
hits = await this.client.search(this.collectionName, {
  vector: { name: this.vectorName, vector },
  limit: prefetchLimit,
  with_payload: true,
  with_vector: false,
});
```

**Dopo:**

```js
const fallbackResult = await this.client.query(this.collectionName, {
  query: { nearest: { name: this.vectorName, vector } },
  limit: prefetchLimit,
  with_payload: true,
  with_vector: false,
});
hits = fallbackResult.points;
```

---

## S03: Migrazione `src/cli.js`

### searchPointGroups — Righe 587-588

**Prima:**

```js
const groupedResults = await sync.client.searchPointGroups(
  sync.collectionName,
  groupConfig,
);
groupCount = groupedResults.groups.length;
```

**Dopo:**

```js
const groupedResults = await sync.client.queryGroups(sync.collectionName, {
  ...groupConfig,
  query: { nearest: { name: sync.vectorName, vector } },
});
groupCount = groupedResults.groups.length;
```

### Fallback search — Righe 601-602

**Prima:**

```js
const rawHits = await sync.client.search(sync.collectionName, searchConfig);
```

**Dopo:**

```js
const searchResult = await sync.client.query(sync.collectionName, {
  ...searchConfig,
  query: { nearest: { name: sync.vectorName, vector } },
});
const rawHits = searchResult.points;
```

---

## S04: Migrazione `src/related-concepts.js`

### Righe 261-268

**Prima:**

```js
secondaryHits = await sync.client.search(collectionName, {
  vector: { name: vectorName, vector },
  limit: Math.max(limit * 2, 30),
  with_payload: true,
  with_vector: false,
});
```

**Dopo:**

```js
const relatedResult = await sync.client.query(collectionName, {
  query: { nearest: { name: vectorName, vector } },
  limit: Math.max(limit * 2, 30),
  with_payload: true,
  with_vector: false,
});
secondaryHits = relatedResult.points;
```

---

## S05: Migrazione `src/related-docs.js`

### Righe 73-82

**Prima:**

```js
hits = await sync.client.search(collectionName, {
  vector: { name: vectorName, vector },
  limit: Math.max(limit * 3, 15),
  with_payload: true,
  with_vector: false,
  filter: {
    must: [{ key: "type", match: { value: "doc" } }],
  },
});
```

**Dopo:**

```js
const docsResult = await sync.client.query(collectionName, {
  query: { nearest: { name: vectorName, vector } },
  limit: Math.max(limit * 3, 15),
  with_payload: true,
  filter: {
    must: [{ key: "type", match: { value: "doc" } }],
  },
});
hits = docsResult.points;
```

---

## S06: Migrazione `src/gsd-qdrant-mcp/index.js`

### Prima search — Righe 181-183

**Prima:**

```js
const rawHits = await sync.client.search(CONFIG.collectionName, searchConfig);
hits = rawHits;
```

**Dopo:**

```js
const mcpSearchResult = await sync.client.query(CONFIG.collectionName, {
  ...searchConfig,
  query: { nearest: { name: CONFIG.vectorName, vector } },
});
hits = mcpSearchResult.points;
```

### Seconda search (doc whitelist) — Righe 307-317

**Prima:**

```js
const docHits = await sync.client.search(CONFIG.collectionName, {
  vector: { name: CONFIG.vectorName, vector: queryVector },
  limit: 10,
  with_payload: true,
  with_vector: false,
  filter: {
    must: [
      { key: "type", match: { value: "doc" } },
      { key: "language", match: { value: "markdown" } },
    ],
  },
});
```

**Dopo:**

```js
const docResult = await sync.client.query(CONFIG.collectionName, {
  query: { nearest: { name: CONFIG.vectorName, vector: queryVector } },
  limit: 10,
  with_payload: true,
  filter: {
    must: [
      { key: "type", match: { value: "doc" } },
      { key: "language", match: { value: "markdown" } },
    ],
  },
});
const docHits = docResult.points;
```

---

## Riepilogo modifiche

| File                              | Modifiche                                             |
| --------------------------------- | ----------------------------------------------------- |
| `package.json`                    | SDK ^1.19.0, Node >=22                                |
| `src/gsd-qdrant-mcp/package.json` | SDK ^1.19.0                                           |
| `src/gsd-qdrant-template.js`      | 2x search → query                                     |
| `src/cli.js`                      | 1x searchPointGroups → queryGroups, 1x search → query |
| `src/related-concepts.js`         | 1x search → query                                     |
| `src/related-docs.js`             | 1x search → query                                     |
| `src/gsd-qdrant-mcp/index.js`     | 2x search → query                                     |

**Totale:** 7 chiamate da migrare, 7 accessi `.points` da aggiungere, 7 wrapper `{ nearest: ... }` da aggiungere.

## Verifica post-modifica

1. `npm install` — installa `@qdrant/js-client-rest@1.19.0`
2. Verificare server Qdrant in esecuzione su 1.19.x
3. Testare:
   - Creazione collection con turboquant
   - Upsert punti
   - Search con prefetch
   - Search con fallback
   - Group search
   - Related concepts
   - Related docs
   - MCP auto_retrieve
