use super::{indexer, resolve, store};
use crate::test_support::TestAppHome;
use std::hint::black_box;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Instant;

const QUERY_SAMPLES: usize = 50;
const SUPPORTED_FILE_COUNTS: [usize; 4] = [5_000, 10_000, 20_000, 50_000];
const INCREMENTAL_SOURCE: &str = "\nexport const incrementalMarker = true;\n";

struct BenchProject {
    root: PathBuf,
    _home: TestAppHome,
}

impl BenchProject {
    fn new() -> Self {
        let home = TestAppHome::new("code-intel-bench");
        let root =
            std::env::temp_dir().join(format!("grok-code-intel-bench-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("create benchmark project");
        Self {
            root: root.canonicalize().expect("canonicalize benchmark project"),
            _home: home,
        }
    }
}

impl Drop for BenchProject {
    fn drop(&mut self) {
        let database = store::database_path(&self.root);
        [
            database.clone(),
            sidecar_path(&database, "-wal"),
            sidecar_path(&database, "-shm"),
        ]
        .into_iter()
        .for_each(|path| {
            let _ = std::fs::remove_file(path);
        });
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn sidecar_path(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

fn requested_file_count() -> usize {
    let Some(value) = std::env::var_os("CODE_INTEL_BENCH_FILES") else {
        return 5_000;
    };
    let value = value
        .to_str()
        .expect("CODE_INTEL_BENCH_FILES must be valid UTF-8")
        .parse::<usize>()
        .expect("CODE_INTEL_BENCH_FILES must be 5000, 10000, 20000, or 50000");
    assert!(
        SUPPORTED_FILE_COUNTS.contains(&value),
        "CODE_INTEL_BENCH_FILES must be 5000, 10000, 20000, or 50000"
    );
    value
}

fn source_for_file(index: usize) -> String {
    let mut source = String::new();
    if index == 0 {
        source.push_str("export function sharedTarget() { return 1; }\n");
    } else {
        source.push_str("import { sharedTarget } from './file-00000';\n");
    }
    source.push_str(&format!(
        "export interface Record{index} {{ value: number; }}\n"
    ));
    source.push_str(&format!("export type State{index} = 'ready' | 'busy';\n"));
    source.push_str(&format!(
        "export class Service{index} {{ run() {{ return {index}; }} }}\n"
    ));
    source.push_str(&format!(
        "export function exportedFunction{index}() {{ return {index}; }}\n"
    ));
    source.push_str(&format!(
        "export const localValue{index} = exportedFunction{index}();\n"
    ));
    let imported_value = if index == 0 {
        String::new()
    } else {
        "sharedTarget() + ".to_owned()
    };
    source.push_str(&format!(
        "export function benchmarkUse{index}() {{ return {imported_value}localValue{index}; }}\n"
    ));
    source
}

fn percentile_ms(mut query: impl FnMut() -> Result<(), String>) -> f64 {
    query().expect("warm up query");
    let mut samples = Vec::with_capacity(QUERY_SAMPLES);
    (0..QUERY_SAMPLES).for_each(|_| {
        let started = Instant::now();
        query().expect("benchmark query");
        samples.push(started.elapsed());
    });
    samples.sort_unstable();
    let p95_index = (samples.len() * 95).div_ceil(100) - 1;
    samples[p95_index].as_secs_f64() * 1_000.0
}

fn file_footprint(database: &Path) -> u64 {
    [
        database.to_path_buf(),
        sidecar_path(database, "-wal"),
        sidecar_path(database, "-shm"),
    ]
    .into_iter()
    .filter_map(|path| std::fs::metadata(path).ok())
    .map(|metadata| metadata.len())
    .sum()
}

#[test]
#[ignore = "performance benchmark"]
fn code_intel_bench() {
    let file_count = requested_file_count();
    let project = BenchProject::new();
    let mut source_total_bytes = 0_u64;
    (0..file_count).for_each(|index| {
        let source = source_for_file(index);
        source_total_bytes += source.len() as u64;
        std::fs::write(project.root.join(format!("file-{index:05}.ts")), source)
            .expect("write benchmark source");
    });

    let cancel = AtomicBool::new(false);
    let started = Instant::now();
    indexer::build(&project.root, true, &cancel, |_, _, _, _| {}).expect("build benchmark index");
    let cold_index_ms = started.elapsed().as_secs_f64() * 1_000.0;

    let updated_path = "file-00001.ts";
    let mut updated_source = std::fs::read_to_string(project.root.join(updated_path))
        .expect("read incremental benchmark source");
    updated_source.push_str(INCREMENTAL_SOURCE);
    source_total_bytes += INCREMENTAL_SOURCE.len() as u64;
    std::fs::write(project.root.join(updated_path), updated_source)
        .expect("write incremental benchmark source");
    let started = Instant::now();
    indexer::refresh_if_changed(&project.root, updated_path).expect("update one indexed file");
    let incremental_update_ms = started.elapsed().as_secs_f64() * 1_000.0;

    let definition_source = std::fs::read_to_string(project.root.join(updated_path))
        .expect("read definition query source");
    let definition_line = definition_source
        .lines()
        .nth(6)
        .expect("definition query line");
    let definition_column = definition_line
        .find("sharedTarget")
        .expect("definition query identifier") as u32
        + 1;
    let definition_p95_ms = percentile_ms(|| {
        let result = resolve::definition(
            &project.root,
            updated_path.into(),
            7,
            definition_column,
            None,
        )?;
        if result.locations.is_empty() {
            return Err("definition query returned no location".into());
        }
        black_box(result);
        Ok(())
    });

    let outline_p95_ms = percentile_ms(|| {
        let result = resolve::outline(&project.root, updated_path.into())?;
        if result.symbols.is_empty() {
            return Err("outline query returned no symbols".into());
        }
        black_box(result);
        Ok(())
    });

    let references_source = std::fs::read_to_string(project.root.join("file-00000.ts"))
        .expect("read references query source");
    let references_column = references_source
        .lines()
        .next()
        .and_then(|line| line.find("sharedTarget"))
        .expect("references query identifier") as u32
        + 1;
    let references_p95_ms = percentile_ms(|| {
        let result =
            resolve::references(&project.root, "file-00000.ts".into(), 1, references_column)?;
        if result.locations.is_empty() {
            return Err("references query returned no locations".into());
        }
        black_box(result);
        Ok(())
    });

    let database_bytes = file_footprint(&store::database_path(&project.root));
    let database_ratio = database_bytes as f64 / source_total_bytes as f64 * 100.0;
    let build_profile = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    };
    println!("Code intelligence benchmark profile: {build_profile}");
    if cfg!(debug_assertions) {
        println!("Release profile is required for final budget comparisons.");
    }
    println!("Dataset files: {file_count}");
    println!("Cold full index wall time: {cold_index_ms:.3} ms");
    println!("Single-file incremental update: {incremental_update_ms:.3} ms");
    println!("Definition query p95 (50 samples after warm-up): {definition_p95_ms:.3} ms");
    println!("Outline query p95 (50 samples after warm-up): {outline_p95_ms:.3} ms");
    println!("References query p95 (50 samples after warm-up): {references_p95_ms:.3} ms");
    println!("Index DB footprint (SQLite + WAL/SHM): {database_bytes} bytes");
    println!("Source total size: {source_total_bytes} bytes");
    println!("Index/source size ratio: {database_ratio:.3}%");
    println!("RSS: not measured");
}
