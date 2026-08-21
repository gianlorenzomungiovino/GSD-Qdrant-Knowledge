# M006: Semplificazione indicizzazione — un punto per file con metadata arricchiti

**Gathered:** 2025-07-18
**Status:** Ready for planning

## Project Description

CLI Node.js (`gsd-qdrant-knowledge`) che crea e sincronizza una knowledge base semantica di progetto su Qdrant. Supporta query vettoriali con prefetch, filtri must/should basati sull'intent detection, grouping per documento sorgente, e filtro per soglia di rilevanza.

## Why This Milestone

Il sistema attuale indicizza i file code come **multipli chunk** (1500 char ciascuno), creando 3-8 punti Qdrant per ogni file. Questo frammenta la semantica del file: un embedding vede solo una porzione, mentre il grouping client-side (`group_size=2`) tenta di compensare ma non ricostruisce il contesto completo. Il risultato è che query su concetti distribuiti in parti diverse dello stesso file faticano a trovare risultati rilevanti.

Un **singolo punto per file** con full content embedded e metadata arricchiti cattura la semantica complessiva del file, migliorando significativamente la qualità della retrieval senza bisogno di grouping deduplica.

## User-Visible Outcome

### When this milestone is complete, the user can:

- Ottenere risultati di ricerca più pertinenti perché ogni risultato rappresenta un file intero con il suo contesto completo
- Navigare direttamente al punto esatto nel file sorgente grazie alle informazioni startLine/endLine mantenute nel payload

### Entry point / environment

- Entry point: `gsd-qdrant-knowledge context <query>` (CLI) e MCP server (`src/gsd-qdrant-mcp/index.js`)
- Environment: local dev — Qdrant in Docker su localhost:6333, embedding locale con bge-m3 via @xenova/transformers
- Live dependencies involved: Qdrant server, Xenova/bge-m3 (local model)

## Completion Class

- **Contract complete:** Il sync indicizza esattamente 1 punto per file code + 1 punto per doc file. La ricerca ritorna risultati con payload completo e startLine/endLine. Nessun chunk residuo nella collezione.
- **Integration complete:** CLI `context` command e MCP server funzionano correttamente con la nuova struttura dati, restituendo risultati ordinati per score senza grouping.
- **Operational complete:** Il re-index migra pulitamente dalla vecchia struttura (cancellazione + ricreazione punti). Sync incrementale funziona su file modificati.

## Final Integrated Acceptance

To call this milestone complete, we must prove:

1. Un progetto con 50+ file code indicizzato correttamente — ogni file produce esattamente 1 punto Qdrant
2. Una query su un concetto distribuito in più parti dello stesso file trova quel file come risultato (prima il chunking frammentava la semantica)
3. La navigazione startLine/endLine nel payload permette al LLM consumer di aprire il file alla posizione corretta

## Architectural Decisions

### Decision: Un punto per file code con full content embedded

**Decision:** Ogni file code viene indicizzato come un singolo punto Qdrant contenente l'intero contenuto del file nel testo embedding, arricchito da metadata estratti (signatures, comments, exports, imports, symbolNames).

**Rationale:** Il chunking frammenta la semantica — ogni embedding vede solo una porzione di 1500 char. Un singolo embedding su full content cattura le relazioni tra parti diverse del file (es: una funzione definita in alto che chiama un helper definito in basso). bge-m3 supporta fino a 8192 token, sufficiente per la maggior parte dei file code.

**Alternatives Considered:**
- **Smart truncation** — troncare strategicamente i file grandi mantenendo header e funzioni principali. Scartata perché il full content è più semplice da implementare e mantenere, e bge-m3 con mean pooling dà comunque peso alle parti iniziali anche nei testi lunghi.
- **Full content solo nel payload (non embedded)** — embedding su weighted header + signature, full content recuperabile dal payload. Scartata perché riduce la qualità semantica dell'embedding che è il vero motore della retrieval.

### Decision: Ricerca diretta senza grouping

**Decision:** Rimuovere `searchPointGroups(group_by='source', group_size=2)` e usare ricerca diretta con `limit` + `score_threshold`. Ogni risultato è un file intero, non serve deduplica per sorgente.

**Rationale:** Il grouping esisteva perché ogni file produceva 3-8 chunk — il `group_size=2` limitava i duplicati per sorgente. Con un punto per file, ogni risultato è atomico e non c'è più frammentazione da gestire. La logica di fallback client-side (dedup manuale) diventa inutile.

**Alternatives Considered:**
- **Mantenere grouping su metadata diversi** — raggruppare per `kindDetail` o `scope`. Scartata perché il grouping serve solo a limitare duplicati, e con un punto per file non ci sono più duplicati.
- **Mantenere prefetch + fallback** — la logica di prefetch può essere semplificata ma mantenuta come ottimizzazione.

### Decision: Migrazione full re-index

**Decision:** Alla prima esecuzione post-M006, cancellare tutti i punti esistenti del progetto e ricreare da zero con la nuova struttura single-point-per-file.

**Rationale:** La migrazione incrementale (crea nuovi + cancella vecchi chunk) aggiungerebbe complessità temporanea senza beneficio — durante il periodo di transizione ci sarebbero sia chunk che single-points, confondendo la ricerca. Un re-index pulito è più semplice e prevedibile.

**Alternatives Considered:**
- **Incrementale con cleanup parallelo** — creare nuovi punti alongside ai vecchi, poi cancellare i chunk in background. Scartata perché raddoppia temporaneamente lo storage e complica il codice di sync.

## Error Handling Strategy

Il sistema mantiene la stessa strategia esistente: fallback da prefetch a search semplice se Qdrant non supporta prefetch, score_threshold con fallback a soglia più bassa se pochi risultati. La rimozione del chunking semplifica l'error handling perché non ci sono più casi edge legati alla gestione di chunk incompleti o sovrapposti.

## Risks and Unknowns

- **File molto grandi (>8000 caratteri)** — bge-m3 ha un contesto massimo; i file oltre ~20k char potrebbero avere embedding diluiti dal rumore. Il full content viene comunque salvato nel payload per recupero testuale, ma la qualità semantica dell'embedding potrebbe risentirne.
- **Performance indicizzazione** — embeddare il full content di ogni file è più costoso in termini di tempo API/modello rispetto a chunk piccoli. Per progetti con centinaia di file grandi, il sync iniziale potrebbe essere lento.

## Existing Codebase / Prior Art

- `src/gsd-qdrant-template.js` — classe GSDKnowledgeSync: contiene tutta la logica di indicizzazione (chunking, payload building, embedding) che viene semplificata
- `src/cli.js` — CLI entry point con comando `context`: usa searchPointGroups e group_size=2 da rimuovere/sostituire
- `src/re-ranking.js` — recency boost e symbol boost: funzionano ancora sulla nuova struttura (operano sul payload)

## Relevant Requirements

- Requisiti di retrieval semantica cross-project: ogni file deve essere ricercabile come unità atomica con il suo contesto completo
- Requisito di navigazione: i risultati devono permettere al LLM consumer di identificare la posizione esatta nel file sorgente

## Scope

### In Scope

- Rimuovere chunking da GSDKnowledgeSync (chunkFileContent, buildChunkedCodePayload, buildChunkedCodeText)
- Creare nuovo metodo buildSinglePointPayload e buildSinglePointText per file code
- Aggiornare syncToGsdMemory() per creare 1 punto per file invece di N chunk
- Rimuovere searchPointGroups da cli.js — usare ricerca diretta con limit + score_threshold
- Mantenere startLine/endLine nel payload (startLine=1, endLine=totalLines per single-point)
- Gestire migrazione: cancellazione punti esistenti + re-index completo

### Out of Scope / Non-Goals

- Nuovi algoritmi di embedding o sostituzione del modello bge-m3
- Supporto per file binari o formati non testuali
- Ottimizzazione delle performance di indicizzazione (M005 S02 copre embedding caching)
- Modifiche alla struttura della collezione Qdrant (stesso collection 'gsd_memory')

## Technical Constraints

- bge-m3: contesto massimo 8192 token, pooling mean, normalizzazione L2
- Qdrant v1.x: IDs devono essere interi o UUID (non stringhe)
- Embedding locale via @xenova/transformers — nessuna chiamata API esterna durante sync
- Collection unificata 'gsd_memory' condivisa tra tutti i progetti

## Integration Points

- **Qdrant server** — collezione 'gsd_memory', vettore named 'bge-m3-1024', distanza Cosine
- **MCP Server** (`src/gsd-qdrant-mcp/index.js`) — usa la stessa logica di ricerca del CLI, deve essere aggiornato per non usare grouping
- **Re-ranking** (`src/re-ranking.js`) — applyRecencyBoost e applySymbolBoost operano sul payload, compatibili con nuova struttura

## Testing Requirements

Verificare che:
1. Ogni file code produca esattamente 1 punto Qdrant (verifica tramite scroll + count per project_id)
2. La ricerca CLI `context <query>` ritorni risultati con payload completo e startLine/endLine validi
3. Il re-index cancelli tutti i vecchi chunk e crei la nuova struttura
4. I file .md continuino a essere indicizzati come prima (1 punto per doc, senza modifiche)

## Acceptance Criteria

- [ ] GSDKnowledgeSync.syncToGsdMemory() crea 1 punto per file code + 1 punto per doc file
- [ ] Ogni punto code ha payload con: source, language, kindDetail, scope, workspace, signatures, comments, exports, imports, symbolNames, startLine=1, endLine=N (total lines), content (full)
- [ ] CLI `context` usa ricerca diretta (client.search) invece di searchPointGroups
- [ ] Migrazione: al primo sync post-M006, tutti i punti esistenti del progetto vengono cancellati e ricreati
- [ ] Nessun chunk residuo nella collezione dopo il re-index

## Open Questions

- **Performance su progetti grandi** — per un progetto con 200+ file code di media grandezza (5k char ciascuno), quanto tempo impiega il sync iniziale? Il benchmark va fatto dopo l'implementazione.
- **Token budget del CLI output** — se ogni risultato contiene full content, i risultati JSON potrebbero essere molto grandi. trimResultsByTokenBudget già gestisce il trimming a 4000 token totali, quindi è coperto.
