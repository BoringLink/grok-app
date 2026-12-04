use super::indexer;
use super::languages::{self, LanguageKind};
use super::resolve;
use super::store;
use std::path::{Path, PathBuf};
struct Project {
    root: PathBuf,
    _home: crate::test_support::TestAppHome,
}

impl Project {
    fn new() -> Self {
        let home = crate::test_support::TestAppHome::new("code-intel");
        let root = std::env::temp_dir().join(format!("grok-code-intel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        Self {
            root: root.canonicalize().unwrap(),
            _home: home,
        }
    }

    fn write(&self, path: &str, source: &str) {
        let full = self.root.join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, source).unwrap();
    }

    fn index(&self) {
        indexer::build(
            &self.root,
            true,
            &std::sync::atomic::AtomicBool::new(false),
            |_, _, _, _| {},
        )
        .unwrap();
    }

    fn root(&self) -> &Path {
        &self.root
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let db = store::database_path(&self.root);
        [db.clone(), sidecar(&db, "-wal"), sidecar(&db, "-shm")]
            .into_iter()
            .for_each(|path| {
                let _ = std::fs::remove_file(path);
            });
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

#[test]
fn cancelled_index_build_does_not_commit_partial_data() {
    let project = Project::new();
    project.write("main.ts", "export const value = 1;");
    let cancel = std::sync::atomic::AtomicBool::new(true);
    let cancelled = indexer::build(project.root(), true, &cancel, |_, _, _, _| {}).unwrap();
    assert!(cancelled);
    store::prepare(project.root()).unwrap();
    assert_eq!(store::status(project.root()).unwrap().indexed_files, 0);
}

#[test]
fn schema_is_created_and_mismatched_version_is_rebuilt() {
    let project = Project::new();
    store::prepare(project.root()).unwrap();
    assert_eq!(
        store::read_schema_version(project.root()).unwrap(),
        super::SCHEMA_VERSION
    );
    store::reset_schema_for_test(project.root(), 999).unwrap();
    store::prepare(project.root()).unwrap();
    assert_eq!(
        store::read_schema_version(project.root()).unwrap(),
        super::SCHEMA_VERSION
    );
    assert_eq!(store::status(project.root()).unwrap().indexed_files, 0);
}

#[test]
fn typescript_symbols_capture_declarations_and_exports() {
    let project = Project::new();
    let parsed = languages::parse_file(
        project.root(),
        "src/index.ts".into(),
        LanguageKind::TypeScript,
        "export function run() {}\nexport class Runner { execute() {} }\nexport interface Options {}\nexport const count = 1;",
        100,
        1,
        "hash".into(),
    )
    .unwrap();
    let symbols = parsed
        .symbols
        .iter()
        .map(|symbol| (symbol.name.as_str(), symbol.kind.as_str(), symbol.exported))
        .collect::<Vec<_>>();
    assert!(symbols.contains(&("run", "function", true)));
    assert!(symbols.contains(&("Runner", "class", true)));
    assert!(symbols.contains(&("execute", "method", false)));
    assert!(symbols.contains(&("Options", "interface", true)));
    assert!(symbols.contains(&("count", "const", true)));
}

#[test]
fn imports_resolve_relative_paths_and_directory_indexes() {
    let project = Project::new();
    project.write(
        "src/main.ts",
        "import { value as localValue } from '../lib';\nconst dynamic = import('../lib');\nconst common = require('../lib');\nlocalValue();",
    );
    project.write("lib/index.ts", "export const value = 1;");
    let source = std::fs::read_to_string(project.root().join("src/main.ts")).unwrap();
    let parsed = languages::parse_file(
        project.root(),
        "src/main.ts".into(),
        LanguageKind::TypeScript,
        &source,
        source.len(),
        1,
        "hash".into(),
    )
    .unwrap();
    assert_eq!(parsed.imports.len(), 3);
    assert!(parsed
        .imports
        .iter()
        .any(|import| import.kind == "dynamic" && import.specifier == "../lib"));
    assert!(parsed
        .imports
        .iter()
        .any(|import| import.kind == "static" && import.specifier == "../lib"));
    let import = &parsed.imports[0];
    assert_eq!(import.specifier, "../lib");
    assert_eq!(import.resolved_path.as_deref(), Some("lib/index.ts"));
    assert_eq!(
        import.names.get("localValue").map(String::as_str),
        Some("value")
    );
}

#[test]
fn definition_follows_import_binding_to_target_file() {
    let project = Project::new();
    project.write(
        "src/main.ts",
        "import { greet as sayHello } from '../lib';\nsayHello();",
    );
    project.write("lib/index.ts", "export function greet() {}\n");
    project.index();
    let result = resolve::definition(project.root(), "src/main.ts".into(), 2, 3, None).unwrap();
    assert_eq!(result.locations.len(), 1);
    assert_eq!(
        result.locations[0].path,
        project.root().join("lib/index.ts").to_string_lossy()
    );
    assert_eq!(result.locations[0].line, 1);
    assert!(matches!(result.confidence, super::Confidence::Import));
}

#[test]
fn references_only_return_tree_sitter_identifier_occurrences() {
    let project = Project::new();
    project.write(
        "refs.ts",
        "const target = 1;\nconsole.log(target);\n// target\nconst text = 'target';",
    );
    let result = resolve::references(project.root(), "refs.ts".into(), 2, 14).unwrap();
    assert_eq!(result.symbol, "target");
    assert_eq!(result.locations.len(), 2);
    assert_eq!(
        result
            .locations
            .iter()
            .map(|location| location.line)
            .collect::<Vec<_>>(),
        vec![1, 2]
    );
    assert!(!result.truncated);
}

#[test]
fn identifier_lookup_ignores_comments_and_strings() {
    let _project = Project::new();
    let source = "const target = 1;\n// target\nconst text = 'target';";
    assert!(
        languages::identifier_at(Path::new("sample.ts"), source, 2, 5)
            .unwrap()
            .is_none()
    );
    assert!(
        languages::identifier_at(Path::new("sample.ts"), source, 3, 16)
            .unwrap()
            .is_none()
    );
}

#[test]
fn dependency_tree_traverses_outgoing_incoming_and_depth_limits() {
    let project = Project::new();
    project.write("a.ts", "import './b';\n");
    project.write("b.ts", "import './c';\n");
    project.write("c.ts", "import './d';\n");
    project.write("d.ts", "export const done = true;\n");
    project.index();

    let one = resolve::dependency_tree(project.root(), "a.ts".into(), 1, "imports").unwrap();
    assert_eq!(one.nodes.len(), 2);
    assert!(one.edges.iter().any(|edge| edge.to_path.as_deref()
        == Some(project.root().join("b.ts").to_string_lossy().as_ref())));
    let three = resolve::dependency_tree(project.root(), "a.ts".into(), 3, "imports").unwrap();
    assert_eq!(three.nodes.len(), 4);
    assert!(three.edges.len() >= 3);
    let incoming =
        resolve::dependency_tree(project.root(), "b.ts".into(), 1, "importedBy").unwrap();
    assert!(incoming
        .edges
        .iter()
        .any(|edge| edge.from_path == project.root().join("a.ts").to_string_lossy()));
    assert!(incoming
        .nodes
        .iter()
        .any(|node| node.path == project.root().join("a.ts").to_string_lossy()));
}

#[test]
fn project_paths_reject_parent_traversal_and_external_files() {
    let project = Project::new();
    project.write("inside.ts", "export const inside = 1;");
    assert_eq!(
        resolve::validate_project_path(project.root(), "inside.ts").unwrap(),
        "inside.ts"
    );
    assert!(resolve::validate_project_path(project.root(), "../outside.ts").is_err());
    assert!(resolve::validate_project_path(project.root(), "/etc/passwd").is_err());
}
