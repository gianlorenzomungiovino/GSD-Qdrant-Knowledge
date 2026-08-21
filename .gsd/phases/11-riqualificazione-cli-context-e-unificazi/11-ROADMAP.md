# M011: Riqualificazione CLI context e unificazione scoring

**Vision:** Riqualificare il CLI context da semplice retriever JSON a panoramica analitica umana. Unificare la formula di scoring su tutti e 3 gli entry point (CLI, MCP, Template) usando il composite score del MCP. Il CLI passerà da output grezzo a tabella strutturata con: file/descrizione/progetto/tecnica, concetti correlati espansi semanticamente, documentazione utile, e pattern rilevati.

## Success Criteria

- CLI e MCP usano lo stesso composite score con threshold 0.70/0.48
- CLI context restituisce tabella strutturata (File|Descrizione|Progetto|Tecnica) invece di JSON grezzo
- Pattern tecnologici rilevati automaticamente e mostrati in evidenza
- Concetti correlati espansi semanticamente con descrizioni leggibili
- Documentazione correlata mostrata solo se presente nel DB
- Zero chiamate a LLM esterni — tutto euristiche Node.js

## Slices

- [x] **S01: Unificazione formula scoring su composite** `risk:medium` `depends:[]`
  > After this: CLI e MCP usano lo stesso composite score con threshold 0.70/0.48 — zero risultati persi dal raw filtering

- [x] **S02: CLI output redesign tabella e pattern detection** `risk:medium` `depends:[S01]`
  > After this: CLI restituisce tabella File|Descrizione|Progetto|Tecnica con pattern rilevati in grassetto

- [x] **S03: CLI conceptual expansion concetti e docs correlati** `risk:medium` `depends:[S02]`
  > After this: CLI mostra concetti correlati trovati nel DB (con descrizioni) e documentazione utile sotto la tabella

## Boundary Map

Not provided.
