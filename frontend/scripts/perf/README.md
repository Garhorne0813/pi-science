# Frontend Performance Benchmark Suite (S0)

Reproducible build, dev-server, and real-page Chromium E2E benchmarks for PR #294 regression tracking and cumulative validation (R04, R24, R25, R26, R27).

## Clean Environment Prerequisite (R25)

Always run final acceptance benchmarks after a clean frozen-lockfile install matching the target commit:

```bash
pnpm install --frozen-lockfile
```

Verify that `patches/@astryxdesign__core@0.7.17.patch` is applied to both `dist/` and `src/` under `frontend/node_modules/@astryxdesign/core/`.

## Scripts

- **Build & Dev graph benchmark** (`N=10` prod builds after 1 warmup + `N=5` cold/warm dev walks):
  ```bash
  node scripts/perf/bench-build-dev.mjs --builds=10 --dev-runs=5 --variant=HEAD --out=/tmp/perf-build.json
  ```
- **Real-page runtime & E2E breakdown** (`--runs=20` recommended as a minimum sample floor; `p95Method: "nearest-rank"`, `p95MinSamplesMet`, and `p95SampleCaveat` document tail-estimate limits, with `median`/`iqr` as the primary CI gate):
  ```bash
  pnpm build
  node scripts/perf/bench-runtime.mjs --runs=20 --variant=HEAD --out=/tmp/perf-runtime.json
  ```

## Statistical Protocol (R26 / R27)

- All summaries report `n`, `median`, `iqr`, `mean`, `sd`, `min`, `max`, `p95`, `p95Method`, `p95MinSamplesMet`, `p95SampleCaveat`, and raw sample arrays.
- Pre-GC and post-GC heap measurements are always reported separately (`HeapProfiler.collectGarbage` x2 after interactive timing completes so GC never contaminates latency).
- `FilesPage` CSV E2E separates **cold first open** (including lazy `TablePreview` chunk load) from **warm second open**, reporting API fetch, lazy chunk duration, Script, RecalcStyle, Layout, and remaining IPC/paint time alongside pure-table (`mountedDataRows`, `mountedColsPerRow`, `tableDomNodes`) and full-page DOM counts.
