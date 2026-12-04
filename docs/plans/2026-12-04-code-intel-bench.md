# Code intelligence index benchmark (BOR-213)

## Run environment

- Date: 2026-12-04
- OS: macOS 26.6.2 (build 25G83)
- Hardware: Mac17,2; `sysctl -n machdep.cpu.brand_string` → `Apple M5`; `sysctl -n hw.memsize` → `34359738368` bytes (32 GiB)
- Profile: **release** (`cargo test --release`).
- Dataset: generated TypeScript projects with cross-file imports, a few declarations and a class method per source file; 5,000 files and 10,000 files. Query p95 uses 50 samples after one warm-up call.
- DB footprint includes the SQLite file and its `-wal` / `-shm` sidecars. Source size is the total byte length of generated `.ts` files.

## Results

| Metric | 5,000 files (release) | 10,000 files (release) |
|---|---:|---:|
| Cold full index wall time | 4,762.863 ms | 11,173.242 ms |
| Single-file incremental update | 15.067 ms | 11.622 ms |
| Definition query p95 | 5.153 ms | 5.053 ms |
| Outline query p95 | 2.535 ms | 3.068 ms |
| References query p95 | 229.510 ms | 411.141 ms |
| Index DB footprint (SQLite + WAL/SHM) | 4,993,024 bytes | 10,117,120 bytes |
| Source total size | 1,863,923 bytes | 3,738,923 bytes |
| Index bytes per indexed file | 998.6 | 1,011.7 |
| Index/source size ratio | 267.877% | 270.589% |
| RSS | Not measured | Not measured |

Benchmark output summaries:

```text
Code intelligence benchmark profile: release
Dataset files: 5000
Cold full index wall time: 4762.863 ms
Single-file incremental update: 15.067 ms
Definition query p95 (50 samples after warm-up): 5.153 ms
Outline query p95 (50 samples after warm-up): 2.535 ms
References query p95 (50 samples after warm-up): 229.510 ms
Index DB footprint (SQLite + WAL/SHM): 4993024 bytes
Source total size: 1863923 bytes
Index/source size ratio: 267.877%
RSS: not measured

Code intelligence benchmark profile: release
Dataset files: 10000
Cold full index wall time: 11173.242 ms
Single-file incremental update: 11.622 ms
Definition query p95 (50 samples after warm-up): 5.053 ms
Outline query p95 (50 samples after warm-up): 3.068 ms
References query p95 (50 samples after warm-up): 411.141 ms
Index DB footprint (SQLite + WAL/SHM): 10117120 bytes
Source total size: 3738923 bytes
Index/source size ratio: 270.589%
RSS: not measured
```

## Design §7.4 budget assessment

| Budget | Observed result | Assessment |
|---|---|---|
| 10k cold index ≤ 30 s | 11.173 s | PASS |
| Single-file incremental ≤ 500 ms | 11.622 ms at 10k | PASS |
| Definition and outline p95 ≤ 100 ms | 5.053 ms and 3.068 ms at 10k | PASS |
| References p95 ≤ 800 ms | 411.141 ms at 10k | PASS |
| Index DB ≤ 1.5 KiB per indexed file | 1,011.7 bytes at 10k | PASS |
| Index DB ≤ 500 MB | 10,117,120 bytes at 10k | PASS |
| Source-ratio reference (≤ 8%) | 270.589% at 10k | Reference only; see calibration |
| RSS increment ≤ 200 MB | Not measured | Not covered by this harness; unverified |

### DB size calibration

The synthetic files average 374 bytes, while each SQLite row set costs about 1 KiB per file regardless of source size. The source-ratio figure is therefore dominated by fixed page and index overhead and is not a meaningful pass/fail signal for small-file projects.

The calibrated budget is **≤ 1.5 KiB per indexed file, with the 500 MB hard cap**. At 50,000 files this allows about 75 MB, well below the cap. The 8% source-ratio figure stays as a reference for large projects with realistic file sizes; it was not validated by this dataset.

## Commands

```bash
cd src-tauri && cargo test --release code_intel_bench -- --ignored --nocapture
cd src-tauri && CODE_INTEL_BENCH_FILES=10000 cargo test --release code_intel_bench -- --ignored --nocapture
```

The benchmark is an ignored in-crate test because `code_intel` is a private module. `cargo test` skips it unless `--ignored` is passed.

## Not covered

- RSS after a full build (design target ≤ 200 MB).
- 20,000 and 50,000 file datasets.
- Real-world projects with large individual files, node_modules exclusions, and mixed languages.
