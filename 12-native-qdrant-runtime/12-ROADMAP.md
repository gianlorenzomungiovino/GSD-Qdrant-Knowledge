# M012: Sostituzione Docker con Qdrant nativo gestito

**Vision:** Sostituire il deployment Docker di Qdrant con un runtime nativo gestito direttamente da GSD: binary extraction, child process management, health check, embedded Web UI serving, e shutdown pulito.

## Slices

- [ ] **M012-S01: Process manager - binary launch, health check, shutdown** `risk:medium` `depends:[]`
  > After this: gsd-qdrant-knowledge sync avvia Qdrant, health check passa, sync eseguito, shutdown pulito

- [ ] **M012-S02: Web UI embedded - asset download, embedding, serving dashboard** `risk:medium` `depends:[M012-S01]`
  > After this: localhost:6333/dashboard mostra Web UI Qdrant

- [ ] **M012-S03: Port conflict detection - rilevamento Qdrant esistente e riutilizzo** `risk:medium` `depends:[M012-S01]`
  > After this: Con Docker Qdrant in esecuzione su 6333, sync lo riutilizza senza errori

- [ ] **M012-S04: Persistence + configuration + logging** `risk:medium` `depends:[M012-S01]`
  > After this: Dati indicizzati sopravvivono tra riavvii, configurazione leggibile, log separati

- [ ] **M012-S05: Cleanup + migration + final integration** `risk:medium` `depends:[M012-S01,M012-S02,M012-S03]`
  > After this: npm uninstall pulisce tutto, migration guide permette a utenti Docker di migrare

## Boundary Map

Not provided.
<!-- gsd:state-version=43:0 -->
