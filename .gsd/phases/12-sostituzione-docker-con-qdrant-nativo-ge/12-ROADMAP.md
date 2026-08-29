# M012: Sostituzione Docker con Qdrant nativo gestito

**Vision:** Sostituire Docker con un runtime Qdrant nativo gestito da GSD: binary extraction, health check, port detection, persistence, Web UI embedded, cleanup.

## Slices

- [ ] **S01: Process manager - binary launch, health check, shutdown** `risk:high` `depends:[]`

  > After this: gsd-qdrant-knowledge sync avvia Qdrant se non attivo, attende health check, esegue sync, ferma Qdrant alla chiusura

- [ ] **S02: Web UI embedded - asset download, embedding, serving dashboard** `risk:medium` `depends:[S01]`

  > After this: localhost:6333/dashboard mostra la Web UI di Qdrant

- [ ] **S03: Port conflict detection - rilevamento Qdrant esistente e riutilizzo** `risk:medium` `depends:[S01]`

  > After this: Con Docker Qdrant attivo su 6333, sync lo riutilizza senza errori

- [ ] **S04: Persistence + configuration + logging** `risk:medium` `depends:[S01]`

  > After this: I dati indicizzati sopravvivono tra riavvii della CLI

- [ ] **S05: Cleanup + migration + final integration** `risk:low` `depends:[S01,S02,S03,S04]`
  > After this: npm uninstall gsd-qdrant-knowledge rimuove tutto, migration guide per utenti Docker

## Boundary Map

Not provided.

<!-- gsd:state-version=150:0 -->
