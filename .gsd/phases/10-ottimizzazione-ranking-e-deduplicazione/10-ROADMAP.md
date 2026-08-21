# M010: Ottimizzazione ranking e deduplicazione risultati

**Vision:** Ottimizzare il retrieval cross-project riducendo i falsi positivi da boost aggressivi e migliorando la diversità dei risultati. La deduplicazione per project_id è già implementata, il milestone verifica che funzioni e affina i parametri di ranking (crossProjectBoost, thresholds, chunking).

## Success Criteria

- Nessun project_id appare più di 2 volte nei risultati finali
- crossProjectBoost ridotto a 0.06, nessun risultato irrilevante da altri progetti nei top-5
- Decisione documentata su chunking size e token budget
- Decisione documentata su thresholds di ricerca
- Tutti i test reali (5+ query) passano senza regressione

## Slices

- [x] **S01: Verifica deduplicazione per project_id** `risk:medium` `depends:[]`
  > After this: Dopo questa, i risultati non mostrano più più di 2 chunk dallo stesso progetto

- [x] **S02: Ridurre crossProjectBoost da 0.12 a 0.06** `risk:medium` `depends:[S01]`
  > After this: Dopo questa, i risultati irrilevanti da altri progetti non superano più quelli pertinenti

- [x] **S03: Valutare chunking size e token budget** `risk:medium` `depends:[]`
  > After this: Dopo questa, abbiamo una decisione informata su chunking size e token budget

- [x] **S04: Valutare thresholds di ricerca** `risk:medium` `depends:[]`
  > After this: Dopo questa, abbiamo una decisione informata sui thresholds

## Boundary Map

Not provided.
