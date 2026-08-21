---
id: T02
parent: S03
milestone: M010
key_files:
  - tests/test-chunking-benchmark.js
  - .gsd/milestones/M010/slices/S03/S03-BENCHMARK.json
key_decisions:
  - Bug fix: overlap calculation — Math.max(overlapStart, splitAt) disabilitava l'overlap, corretto con pos = splitAt - overlapChars
  - Bug fix: rimozione trimEnd sul chunk content per preservare continuità overlap tra chunk adiacenti
  - Token budget è il collo di bottiglia — tutte le configurazioni producono ~125 tokens per risultato grazie al trim a 500 chars
duration: 
verification_result: passed
completed_at: 2026-06-05T15:35:20.557Z
blocker_discovered: false
---

# T02: Benchmark completo: 4 configurazioni chunking testate su 7 file src, tutti 4 test passano, risultati salvati in S03-BENCHMARK.json

**Benchmark completo: 4 configurazioni chunking testate su 7 file src, tutti 4 test passano, risultati salvati in S03-BENCHMARK.json**

## What Happened

Ho creato tests/test-chunking-benchmark.js con una funzione chunkFileContent che simula il chunking dei file sorgente del progetto (7 file JS, totale ~120KB). Il benchmark confronta 4 configurazioni: 800/100, 1500/200 (current), 2000/250, 3000/300.

Durante lo sviluppo ho scoperto e corretto 2 bug nella funzione di chunking:
1. `pos = Math.max(overlapStart, splitAt)` — overlapStart è sempre minore di splitAt, quindi l'overlap era disabilitato. Fissato con `pos = splitAt - overlapChars`.
2. `.trimEnd()` sul chunk content — rimuoveva trailing whitespace rompendo la continuità dell'overlap tra chunk adiacenti. Fissato rimuovendo il trimEnd.

Risultati principali:
- 800/100: 186 chunks, avg 640 chars, embedding 890 — più chunk ma embedding più piccoli
- 1500/200 (current): 100 chunks, avg 1189 chars, embedding 1439 — bilanciato
- 2000/250: 79 chunks, avg 1506 chars, embedding 1756 — compromesso ragionevole
- 3000/300: 54 chunks, avg 2203 chars, embedding 2453 — pochi chunk ma embedding grandi

Il token budget analysis mostra che tutte le configurazioni producono ~125 tokens per risultato (500 chars / 4), perché il trim a 500 chars è il collo di bottiglia, non la dimensione del chunk.

Tutti i 4 test passano: comparison, small-files, overlap, token-budget.
Risultati salvati in .gsd/milestones/M010/slices/S03/S03-BENCHMARK.json con timestamp e node version.

## Verification

Eseguito node --test tests/test-chunking-benchmark.js: tutti 4 test passano (comparison, small-files, overlap, token-budget). Output JSON del benchmark catturato e salvato in S03-BENCHMARK.json.

## Verification Evidence

| # | Command | Exit Code | Verdict | Duration |
|---|---------|-----------|---------|----------|
| 1 | `node --test tests/test-chunking-benchmark.js` | 0 | ✅ pass | 115ms |
| 2 | `test -f .gsd/milestones/M010/slices/S03/S03-BENCHMARK.json && echo 'FILE_EXISTS' || echo 'FILE_MISSING'` | 0 | ✅ pass | 5ms |

## Deviations

None.

## Known Issues

None.

## Files Created/Modified

- `tests/test-chunking-benchmark.js`
- `.gsd/milestones/M010/slices/S03/S03-BENCHMARK.json`
