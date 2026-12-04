# Code intelligence index benchmark (BOR-213)

## Run environment

- Date: 2026-12-04
- OS: macOS 26.6.2 (build 25G83)
- Hardware: Mac17,2; `sysctl -n machdep.cpu.brand_string` → `Apple M5`; `sysctl -n hw.memsize` → `34359738368` bytes (32 GiB)
- Profile: **debug** for the completed measurements below; they are not release numbers.
- Dataset: generated TypeScript projects with cross-file imports, a few declarations and a class method per source file; default 5,000 files and an additional 10,000-file run. Query p95 uses 50 samples after one warm-up call.
- DB footprint includes the SQLite file and its `-wal` / `-shm` sidecars. Source size is the total byte length of generated `.ts` files.

## Results

| Metric | 5,000 files (debug) | 10,000 files (debug) |
|---|---:|---:|
| Cold full index wall time | 7,338.353 ms | 18,160.288 ms |
| Single-file incremental update | 10.861 ms | 10.456 ms |
| Definition query p95 | 7.100 ms | 6.177 ms |
| Outline query p95 | 2.960 ms | 3.441 ms |
| References query p95 | 306.390 ms | 497.513 ms |
| Index DB footprint (SQLite + WAL/SHM) | 4,993,024 bytes | 10,117,120 bytes |
| Source total size | 1,863,923 bytes | 3,738,923 bytes |
| Index/source size ratio | 267.877% | 270.589% |
| RSS | Not measured | Not measured |

The completed benchmark command summaries were:

```text
Code intelligence benchmark profile: debug
Release profile is required for final budget comparisons.
Dataset files: 5000
Cold full index wall time: 7338.353 ms
Single-file incremental update: 10.861 ms
Definition query p95 (50 samples after warm-up): 7.100 ms
Outline query p95 (50 samples after warm-up): 2.960 ms
References query p95 (50 samples after warm-up): 306.390 ms
Index DB footprint (SQLite + WAL/SHM): 4993024 bytes
Source total size: 1863923 bytes
Index/source size ratio: 267.877%
RSS: not measured

Code intelligence benchmark profile: debug
Release profile is required for final budget comparisons.
Dataset files: 10000
Cold full index wall time: 18160.288 ms
Single-file incremental update: 10.456 ms
Definition query p95 (50 samples after warm-up): 6.177 ms
Outline query p95 (50 samples after warm-up): 3.441 ms
References query p95 (50 samples after warm-up): 497.513 ms
Index DB footprint (SQLite + WAL/SHM): 10117120 bytes
Source total size: 3738923 bytes
Index/source size ratio: 270.589%
RSS: not measured
```

## Design §7.4 budget assessment

| Budget | Observed result | Assessment |
|---|---|---|
| 10k cold index ≤ 30 s | 18.160 s in debug | Numerically within budget in this debug run; release budget **not verified**. |
| Single-file incremental ≤ 500 ms | 10.456 ms at 10k in debug | Numerically within budget in this debug run; release budget **not verified**. |
| Definition and outline p95 ≤ 100 ms | 6.177 ms and 3.441 ms at 10k in debug | Numerically within budget in this debug run; release budget **not verified**. |
| References p95 ≤ 800 ms | 497.513 ms at 10k in debug | Numerically within budget in this debug run; release budget **not verified**. |
| DB ≤ 8% of source | 270.589% at 10k (267.877% at 5k) | **FAIL** at both sizes. |
| DB ≤ 500 MB | 10,117,120 bytes at 10k | PASS for the measured datasets. |
| RSS increment ≤ 200 MB | Not measured | Not covered by this harness; unverified. |

The source-size ratio budget is missed plainly: the measured index footprint exceeds the generated source total. The latency comparisons above are debug-only diagnostics and do not establish the release-profile budgets.

## Commands and release-build limitation

The required release command was attempted:

```bash
cd src-tauri && cargo test --release code_intel_bench -- --ignored --nocapture
```

The runner stopped the release build for timeout while compiling the test crate (progress had reached 694/697); the benchmark test did not start, so **no release measurements were produced**. The completed fallback measurements used:

```bash
cd src-tauri && cargo test code_intel_bench -- --ignored --nocapture
cd src-tauri && CODE_INTEL_BENCH_FILES=10000 cargo test code_intel_bench -- --ignored --nocapture
```

These results must not be presented as release numbers. Re-run the release command on an environment that can finish the optimized build before using them to accept or reject release performance budgets.
