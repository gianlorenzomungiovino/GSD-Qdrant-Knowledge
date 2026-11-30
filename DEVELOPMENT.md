# Development — measurement tools (`dev/`)

`dev/` is the measurement surface behind the quantitative claims in `CHANGELOG.md` (recall, storage ratios, retrieval thresholds). It is **not published** — the `files` whitelist in `package.json` excludes it, so these commands only work inside a clone of this repo.

## Tools

| Module | Purpose | Contract |
|---|---|---|
| `dev/mcp-config-resolver.js` | Resolves server/collection/vector/quantization from `.mcp.json` → `process.env` → defaults (single source of truth for all dev tools) | pure core, no network |
| `dev/snapshot-capture.js` | Snapshot engine: read-only capture of a real collection (`getCollection` + `scroll`), fingerprint, guardrail, copy into a disposable `gsd_test_*` collection | never mutates the real collection |
| `dev/quantization-benchmark.js` | Quantization recall (ANN vs exact, internal brute-force baseline) + storage ratios on the snapshot: rows `none`, `bits8`, `bits4`; savings labelled `theoretical` | refuses with **exit 2** when `QDRANT_MIN_POINTS` is unset; server failure exits 1 loudly |
| `dev/threshold-calibration.js` | Retrieval-score threshold calibration on the same snapshot base (`queryGroups group_by 'source'`), reading `dev/calibration-thresholds.json` | unexpected `GroupResult` shape → named `CALIBRATION SERVER ERROR`, exit 1 |

## Commands

```
npm run bench              # quantization benchmark (needs live Qdrant + QDRANT_MIN_POINTS)
npm run calibrate          # threshold calibration (needs live Qdrant)
npm run demo:live          # snapshot engine against the live server, read-only
npm run demo:bench-live    # benchmark end-to-end: three recall rows asserted, gsd_test_bench_* residue asserted zero
npm run demo:calibrate-live # calibration end-to-end, spawned CLI children (guardrail exit 2 vs measured exit 0)
```

The demos use `spawnSync` (not `execSync`) so the guardrail's planned exit 2 is read as a value instead of thrown, and they assert zero `gsd_test_*` residue after cleanup.

## Tests

The dev-tool tests live under `test/*-dev.test.js` (they require the modules through `../dev/`) so that the canonical suite covers them. `npm test` is `node --test --test-concurrency=1 "test/**/*.test.js"` — the quotes matter: Node matches the glob itself, so it works under cmd.exe on Windows too. Plain `node --test` discovery skips these files, and an *unquoted* glob is expanded by the shell and silently drops them; keep the quoted form.
