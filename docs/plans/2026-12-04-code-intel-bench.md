# Code intelligence index benchmark

## Run environment

- Date: 2026-12-06
- OS: macOS 26.6.2 (build 25G83)
- Hardware: Mac17,2; `sysctl -n machdep.cpu.brand_string` → `Apple M5`; `sysctl -n hw.memsize` → `34359738368` bytes (32 GiB)
- Profile: **release** (`cargo test --release`).
- Dataset: generated TypeScript projects with cross-file imports, a few declarations and a class method per source file; 5,000, 10,000, 20,000, and 50,000 files. Query p95 uses 50 samples after one warm-up call.
- DB footprint includes the SQLite file and its `-wal` / `-shm` sidecars. Source size is the total byte length of generated `.ts` files.
- Peak RSS was captured by `/usr/bin/time -l` around each standalone release test process. The harness itself does not measure RSS. Timings and RSS are one sequential run on this machine and can vary between runs.

## Results

| Metric | 5,000 files | 10,000 files | 20,000 files | 50,000 files |
|---|---:|---:|---:|---:|
| Cold full index wall time | 896.900 ms | 5,553.332 ms | 8,456.362 ms | 21,953.519 ms |
| Single-file incremental update | 7.604 ms | 11.034 ms | 5.987 ms | 8.690 ms |
| Definition query p95 | 4.432 ms | 7.076 ms | 4.710 ms | 5.396 ms |
| Outline query p95 | 3.380 ms | 3.702 ms | 3.800 ms | 3.997 ms |
| References query p95 | 260.325 ms | 425.984 ms | 836.991 ms | 1,983.485 ms |
| Index DB footprint (SQLite + WAL/SHM) | 4,833,280 bytes | 9,699,328 bytes | 19,562,496 bytes | 49,291,264 bytes |
| Source total size | 1,863,923 bytes | 3,738,923 bytes | 7,588,923 bytes | 19,138,923 bytes |
| Index bytes per indexed file | 966.7 | 969.9 | 978.1 | 985.8 |
| Index/source size ratio | 259.3% | 259.4% | 257.8% | 257.5% |
| Peak test-process RSS | 24,854,528 bytes | 27,099,136 bytes | 32,636,928 bytes | 135,823,360 bytes |

The 50,000-file run completed in 21.954 seconds. References p95 scales past the 800 ms target above 10,000 files; the larger figures are observations, not the 10,000-file acceptance budget.

## Design §7.4 budget assessment

| Budget | Observed result | Assessment |
|---|---|---|
| 10k cold index ≤ 30 s | 5.553 s | PASS |
| Single-file incremental ≤ 500 ms | 11.034 ms at 10k | PASS |
| Definition and outline p95 ≤ 100 ms | 7.076 ms and 3.702 ms at 10k | PASS |
| References p95 ≤ 800 ms | 425.984 ms at 10k; 836.991 ms at 20k; 1,983.485 ms at 50k | PASS at 10k; larger observations exceed the target |
| Index DB ≤ 1.5 KiB per indexed file | 969.9 bytes at 10k; 985.8 bytes at 50k | PASS |
| Index DB budget ≤ 500 MB (soft cap) | 49,291,264 bytes at 50k | PASS |
| Source-ratio reference (≤ 8%) | 259.4% at 10k | Reference only; see calibration |
| RSS increment ≤ 200 MB | Peak test-process RSS was 135,823,360 bytes at 50k | App RSS delta was not measured; not directly comparable |

### DB size calibration

The synthetic files average 374 bytes, while each SQLite row set costs about 1 KiB per file regardless of source size. The source-ratio figure is therefore dominated by fixed page and index overhead and is not a meaningful pass/fail signal for small-file projects.

The calibrated budget is **≤ 1.5 KiB per indexed file, with a 500 MB soft cap**. At 50,000 files this allows about 75 MB, well below the soft cap. The 8% source-ratio figure stays as a reference for large projects with realistic file sizes; it was not validated by this dataset.

## Commands

```bash
cd src-tauri && cargo test --release code_intel_bench -- --ignored --nocapture
cd src-tauri && CODE_INTEL_BENCH_FILES=10000 cargo test --release code_intel_bench -- --ignored --nocapture
cd src-tauri && CODE_INTEL_BENCH_FILES=20000 cargo test --release code_intel_bench -- --ignored --nocapture
cd src-tauri && CODE_INTEL_BENCH_FILES=50000 cargo test --release code_intel_bench -- --ignored --nocapture
```

The benchmark is an ignored in-crate test because `code_intel` is a private module. `cargo test` skips it unless `--ignored` is passed. For peak RSS, run the executable printed by `cargo test --release --no-run code_intel_bench` under `/usr/bin/time -l`; the executable name includes a Cargo-generated hash.

## Not covered

- RSS increase of a running Grok App process over its pre-index baseline.
- Real-world projects with large individual files, `node_modules` exclusions, and mixed languages.
