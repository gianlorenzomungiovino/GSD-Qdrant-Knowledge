# M009: Pulizia codebase e abilitazione CODEBASE.md embedding

**Vision:** Rimuovere stopwords.js e codice morto, abilitare CODEBASE.md nell'embedding, pulire esportazioni non usate, fixare CLI path matching, aggiornare KNOWLEDGE.md con esempio concreto, eliminare README.md obsoleto di gsd-qdrant-mcp.

## Success Criteria

- stopwords.js eliminato, zero riferimenti in tutta la codebase
- auto-retrieve-mcp.js e install-gsd-extension.js eliminati (codice morto)
- extractKeywords() e extractTokens() funzionano con solo filtro lunghezza token
- normalizeQuery() semplificato senza stopwords
- Zero exports non usate rimanenti
- CLI path matching attivo (applyRecencyBoost con rawQuery)
- KNOWLEDGE.md Query tips con esempio concreto
- CODEBASE.md indicizzato in Qdrant
- package.json pulito da file eliminati
- MCP README eliminato (ridondante)

## Slices

- [x] **S01: Elimina stopwords.js** `risk:medium` `depends:[]`
  > After this: Nessun file nel progetto referenzia stopwords.js

- [x] **S02: Elimina codice morto** `risk:medium` `depends:[]`
  > After this: auto-retrieve-mcp.js e install-gsd-extension.js non sono require() da nessun file

- [x] **S03: Pulisci dipendenze stopwords** `risk:medium` `depends:[S01]`
  > After this: extractKeywords() e extractTokens() funzionano senza stopwords

- [x] **S04: Pulisci normalizeQuery** `risk:medium` `depends:[S01]`
  > After this: Cache key normalization funziona senza stopwords

- [x] **S05: Pulisci exports non usate** `risk:medium` `depends:[S03,S04]`
  > After this: Tutte le exports rimanenti sono effettivamente usate

- [x] **S06: Fix CLI path matching** `risk:medium` `depends:[]`
  > After this: applyRecencyBoost riceve rawQuery e abilita path matching

- [x] **S07: Arricchisci KNOWLEDGE.md** `risk:medium` `depends:[]`
  > After this: Query tips include esempio concreto

- [x] **S08: Abilita CODEBASE.md embedding** `risk:medium` `depends:[]`
  > After this: CODEBASE.md è indicizzato in Qdrant

- [x] **S09: Pulisci package.json** `risk:medium` `depends:[S01,S02]`
  > After this: npm pack genera tarball senza file eliminati

- [x] **S10: Elimina MCP README obsoleto** `risk:medium` `depends:[]`
  > After this: MCP server documentato nel main README

## Boundary Map

Not provided.
