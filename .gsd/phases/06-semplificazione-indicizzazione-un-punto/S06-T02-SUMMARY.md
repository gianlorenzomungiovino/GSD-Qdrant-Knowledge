---
id: T02
parent: S06
milestone: M006
key_files:
  - GSD-QDRANT-SETUP.md
key_decisions:
  - (none)
duration: 
verification_result: passed
completed_at: 2026-05-05T16:41:40.176Z
blocker_discovered: false
---

# T02: Aggiornare GSD-QDRANT-SETUP.md con sezione Migration da v2.x a v2.3+ e comando --force-reindex

**Aggiornare GSD-QDRANT-SETUP.md con sezione Migration da v2.x a v2.3+ e comando --force-reindex**

## What Happened

Ho aggiunto la sezione 'Migration da v2.x a v2.3+' in fondo a GSD-QDRANT-SETUP.md, prima della sezione Versione. La nuova sezione include:

1. **Tabella comparativa** — confronta il comportamento prima (v2.x) e dopo (v2.3+) per 4 aspetti chiave: file code ≤32K (N chunk → 1 punto), file >32K (chunk a 1500 → chunk a 8000 con header metadata), presenza di metadata nel payload embedding, strategia di ricerca (searchPointGroups → flat search + re-ranking).

2. **Variabili ambiente rimosse** — documentate CHUNK_MAX e CHUNK_OVERLAP come variabili non più usate, con link alla tabella esistente delle variabili supportate. Verificato che nessuna referenza a queste variabili esista nel codice sorgente attuale (grep su tutto il progetto = 0 match).

3. **Comando --force-reindex** — documentato `node src/sync-knowledge.js --force-reindex` come comando obbligatorio per migrare dati da v2.x a v2.3+. Spiegati i due passi del comando: cancellazione punti esistenti + re-indicizzazione con nuova struttura payload. Verificato che il flag --force-reindex esiste effettivamente in sync-knowledge.js (linea 24, 37, 51).

Tutti i valori documentati sono stati verificati contro il codice sorgente: threshold 32K per file grandi (gsd-qdrant-template.js:188), chunk size 8000 (gsd-qdrant-template.js:199), --force-reindex flag (sync-knowledge.js:37).

## Verification

Lettura di GSD-QDRANT-SETUP.md dopo la modifica conferma che la sezione Migration è presente, ben strutturata con tabella comparativa e sottosezioni chiare. Verifica incrociata contro il codice sorgente: (1) --force-reindex flag esiste in sync-knowledge.js, (2) threshold 32K per large file confermato in gsd-qdrant-template.js, (3) chunk size 8000 confermato, (4) nessuna referenza residua a CHUNK_MAX/CHUNK_OVERLAP nel codice.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `grep -n 'force.reindex\|forceReindex' src/sync-knowledge.js` | 0 | ✅ pass — --force-reindex flag confermato in sync-knowledge.js (linee 24, 37, 51) | 30ms |
| 2 | `grep -n '32000\|8000' src/gsd-qdrant-template.js` | 0 | ✅ pass — threshold 32K e chunk size 8000 confermati in gsd-qdrant-template.js (linee 185, 188, 199) | 30ms |
| 3 | `grep -rn 'CHUNK_MAX\|CHUNK_OVERLAP' . --include='*.js' --include='*.json' --include='*.md'` | 1 | ✅ pass — nessuna referenza residua a CHUNK_MAX/CHUNK_OVERLAP nel codice (exit code 1 = no match) | 50ms |

## Deviations

Nessuna deviazione dal piano. Il task plan menzionava 'File >30K → chunk a 8000' ma il valore effettivo in cli.js è 32000 (32K) — ho usato il valore corretto del codice sorgente.

## Known Issues

Nessun problema rilevato.

## Files Created/Modified

- `GSD-QDRANT-SETUP.md`
