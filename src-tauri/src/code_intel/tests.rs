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

    fn from_fixture(language: &str) -> Self {
        let project = Self::new();
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/code-intel")
            .join(language);
        copy_fixture(&source, project.root());
        project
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

fn copy_fixture(source: &Path, target: &Path) {
    std::fs::create_dir_all(target).unwrap();
    std::fs::read_dir(source)
        .unwrap()
        .filter_map(Result::ok)
        .for_each(|entry| {
            let source_path = entry.path();
            let target_path = target.join(entry.file_name());
            if source_path.is_dir() {
                copy_fixture(&source_path, &target_path);
            } else {
                std::fs::copy(source_path, target_path).unwrap();
            }
        });
}

fn parse_project_file(project: &Project, path: &str) -> languages::ParsedFile {
    let source = std::fs::read_to_string(project.root().join(path)).unwrap();
    let kind = languages::language_for_path(Path::new(path)).unwrap();
    languages::parse_file(
        project.root(),
        path.to_owned(),
        kind,
        &source,
        source.len(),
        1,
        "fixture".into(),
    )
    .unwrap()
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
fn python_pack_indexes_symbols_imports_and_project_package_roots() {
    let project = Project::from_fixture("python");
    let api = parse_project_file(&project, "src/demo/api.py");
    assert!(api
        .symbols
        .iter()
        .any(|symbol| { symbol.name == "greet" && symbol.kind == "function" && symbol.exported }));
    assert!(api
        .symbols
        .iter()
        .any(|symbol| { symbol.name == "Runner" && symbol.kind == "class" && symbol.exported }));
    assert!(api.symbols.iter().any(|symbol| {
        symbol.name == "execute"
            && symbol.kind == "method"
            && symbol.container.as_deref() == Some("Runner")
    }));
    assert!(api
        .symbols
        .iter()
        .any(|symbol| { symbol.name == "BASE_VALUE" && symbol.kind == "var" && symbol.exported }));
    assert!(api
        .symbols
        .iter()
        .any(|symbol| { symbol.name == "_private_value" && !symbol.exported }));

    let consumer = parse_project_file(&project, "src/demo/consumer.py");
    assert_eq!(consumer.imports.len(), 6);
    let relative = consumer
        .imports
        .iter()
        .find(|import| import.specifier == ".api" && import.names.contains_key("say_hello"))
        .unwrap();
    assert_eq!(relative.resolved_path.as_deref(), Some("src/demo/api.py"));
    assert_eq!(
        relative.names.get("say_hello").map(String::as_str),
        Some("greet")
    );
    assert!(consumer.imports.iter().any(|import| {
        import.specifier == ".api"
            && import.names.get("Runner").map(String::as_str) == Some("Runner")
    }));
    let absolute_binding = consumer
        .imports
        .iter()
        .find(|import| import.names.contains_key("absolute_greet"))
        .unwrap();
    assert_eq!(absolute_binding.specifier, "demo.api");
    assert!(!absolute_binding.names.contains_key("demo"));
    assert_eq!(
        absolute_binding
            .names
            .get("absolute_greet")
            .map(String::as_str),
        Some("greet")
    );
    let absolute = consumer
        .imports
        .iter()
        .find(|import| import.specifier == "demo.api" && import.names.contains_key("api"))
        .unwrap();
    assert_eq!(absolute.resolved_path.as_deref(), Some("src/demo/api.py"));
    assert_eq!(absolute.names.get("api").map(String::as_str), Some("*"));
    assert!(consumer.imports.iter().any(|import| {
        import.specifier == "demo"
            && import.resolved_path.as_deref() == Some("src/demo/__init__.py")
    }));
    assert!(consumer
        .imports
        .iter()
        .any(|import| import.specifier == ".missing" && import.resolved_path.is_none()));

    project.index();
    let definition =
        resolve::definition(project.root(), "src/demo/consumer.py".into(), 9, 14, None).unwrap();
    assert_eq!(definition.locations.len(), 1);
    assert_eq!(
        definition.locations[0].path,
        project.root().join("src/demo/api.py").to_string_lossy()
    );
    assert_eq!(definition.locations[0].line, 5);

    let mapped_import = parse_project_file(&project, "mapped_consumer.py")
        .imports
        .remove(0);
    assert_eq!(
        mapped_import.resolved_path.as_deref(),
        Some("lib/acme/widget.py")
    );
    let submodule = parse_project_file(&project, "src/demo/submodule_consumer.py");
    assert_eq!(submodule.imports.len(), 2);
    assert!(submodule
        .imports
        .iter()
        .all(|import| { import.resolved_path.as_deref() == Some("src/demo/helper.py") }));
    [4, 5].into_iter().for_each(|line| {
        let definition = resolve::definition(
            project.root(),
            "src/demo/submodule_consumer.py".into(),
            line,
            18,
            None,
        )
        .unwrap();
        assert_eq!(definition.locations.len(), 1);
        assert_eq!(
            definition.locations[0].path,
            project.root().join("src/demo/helper.py").to_string_lossy()
        );
    });
    let mapped_definition =
        resolve::definition(project.root(), "mapped_consumer.py".into(), 3, 16, None).unwrap();
    assert_eq!(mapped_definition.locations.len(), 1);
    assert_eq!(
        mapped_definition.locations[0].path,
        project.root().join("lib/acme/widget.py").to_string_lossy()
    );

    let dependencies =
        resolve::dependency_tree(project.root(), "src/demo/consumer.py".into(), 1, "imports")
            .unwrap();
    assert!(dependencies.edges.iter().any(|edge| edge.resolved));
    assert!(dependencies.edges.iter().any(|edge| !edge.resolved));
    assert!(store::status(project.root())
        .unwrap()
        .languages
        .contains(&"python".to_owned()));
    let parent_imports = parse_project_file(&project, "src/demo/sub/consumer.py").imports;
    assert!(parent_imports.iter().any(|import| {
        import.specifier == "..api" && import.resolved_path.as_deref() == Some("src/demo/api.py")
    }));
    assert!(parent_imports.iter().any(|import| {
        import.specifier == ".." && import.resolved_path.as_deref() == Some("src/demo/__init__.py")
    }));
    assert_eq!(
        languages::language_for_path(Path::new("src/demo/api.pyi")),
        Some(LanguageKind::Python)
    );
    assert!(parse_project_file(&project, "src/demo/api.pyi")
        .symbols
        .iter()
        .any(|symbol| symbol.name == "greet"));
}

#[test]
fn python_setup_cfg_declares_additional_package_roots() {
    let project = Project::new();
    project.write("setup.cfg", "[options]\npackage_dir =\n    =src\n");
    project.write("src/sample_pkg/api.py", "def exported() -> None: pass\n");
    project.write("consumer.py", "import sample_pkg.api\n");
    let consumer = parse_project_file(&project, "consumer.py");
    assert_eq!(
        consumer.imports[0].resolved_path.as_deref(),
        Some("src/sample_pkg/api.py")
    );
}

#[test]
fn python_symbols_exclude_local_classes_and_non_binding_assignment_targets() {
    let project = Project::new();
    let source = "object.field = 1\nitems[index] = 2\nfirst, (second, *rest) = (1, (2, 3))\ndef outer():\n    class Local:\n        def method(self):\n            pass\nclass Container:\n    class Nested:\n        def run(self):\n            pass\n";
    let parsed = languages::parse_file(
        project.root(),
        "symbols.py".into(),
        LanguageKind::Python,
        source,
        source.len(),
        1,
        "hash".into(),
    )
    .unwrap();
    ["first", "second", "rest"].into_iter().for_each(|name| {
        assert!(parsed.symbols.iter().any(|symbol| symbol.name == name));
    });
    ["object", "field", "items", "index", "Local", "method"]
        .into_iter()
        .for_each(|name| {
            assert!(!parsed.symbols.iter().any(|symbol| symbol.name == name));
        });
    assert!(parsed.symbols.iter().any(|symbol| {
        symbol.name == "Nested" && symbol.container.as_deref() == Some("Container")
    }));
    assert!(parsed
        .symbols
        .iter()
        .any(|symbol| { symbol.name == "run" && symbol.container.as_deref() == Some("Nested") }));
}

#[test]
fn rust_pack_indexes_items_and_resolves_module_use_and_definition_edges() {
    let project = Project::from_fixture("rust");
    let api = parse_project_file(&project, "src/api.rs");
    [
        ("VALUE", "const", None),
        ("VERSION", "static", None),
        ("Label", "type", None),
        ("Runner", "struct", None),
        ("State", "enum", None),
        ("Service", "trait", None),
        ("execute", "method", Some("Runner")),
        ("start", "method", Some("Service")),
    ]
    .into_iter()
    .for_each(|(name, kind, container)| {
        assert!(api.symbols.iter().any(|symbol| {
            symbol.name == name && symbol.kind == kind && symbol.container.as_deref() == container
        }));
    });
    assert!(api
        .symbols
        .iter()
        .any(|symbol| symbol.name == "crate_only" && symbol.exported));

    let library = parse_project_file(&project, "src/lib.rs");
    assert!(library
        .symbols
        .iter()
        .any(|symbol| symbol.name == "local_macro" && symbol.kind == "macro"));
    assert_eq!(library.imports.len(), 7);
    assert!(!library
        .imports
        .iter()
        .any(|import| import.specifier == "generated"));
    assert!(library.imports.iter().any(|import| {
        import.kind == "mod"
            && import.specifier == "api"
            && import.resolved_path.as_deref() == Some("src/api.rs")
    }));
    assert!(library.imports.iter().any(|import| {
        import.specifier == "crate::api::greet"
            && import.resolved_path.as_deref() == Some("src/api.rs")
            && import.names.get("imported_greet").map(String::as_str) == Some("greet")
    }));
    assert!(library.imports.iter().any(|import| {
        import.specifier == "crate::api::Runner"
            && import.names.get("Runner").map(String::as_str) == Some("Runner")
    }));
    assert!(library
        .imports
        .iter()
        .any(|import| import.specifier == "crate::missing::Missing"
            && import.resolved_path.is_none()));
    let nested = parse_project_file(&project, "src/nested/mod.rs");
    assert!(nested.imports.iter().any(|import| {
        import.kind == "mod"
            && import.specifier == "child"
            && import.resolved_path.as_deref() == Some("src/nested/child.rs")
    }));
    assert!(nested.imports.iter().any(|import| {
        import.specifier == "super::api::greet"
            && import.resolved_path.as_deref() == Some("src/api.rs")
    }));
    assert!(nested.imports.iter().any(|import| {
        import.specifier == "self::child::run"
            && import.resolved_path.as_deref() == Some("src/nested/child.rs")
    }));

    project.write(
        "src/consumer.rs",
        "use crate::api::crate_only;\nfn call() { crate_only(); }\n",
    );
    project.index();
    let definition = resolve::definition(project.root(), "src/lib.rs".into(), 17, 8, None).unwrap();
    assert_eq!(definition.locations.len(), 1);
    assert_eq!(
        definition.locations[0].path,
        project.root().join("src/api.rs").to_string_lossy()
    );
    assert_eq!(definition.locations[0].line, 5);
    let restricted_visibility =
        resolve::definition(project.root(), "src/consumer.rs".into(), 2, 14, None).unwrap();
    assert_eq!(restricted_visibility.locations.len(), 1);
    assert_eq!(
        restricted_visibility.locations[0].path,
        project.root().join("src/api.rs").to_string_lossy()
    );
    assert_eq!(restricted_visibility.locations[0].line, 4);
    let dependencies =
        resolve::dependency_tree(project.root(), "src/lib.rs".into(), 1, "imports").unwrap();
    assert!(dependencies.edges.iter().any(|edge| edge.resolved));
    assert!(dependencies.edges.iter().any(|edge| !edge.resolved));
    assert!(store::status(project.root())
        .unwrap()
        .languages
        .contains(&"rust".to_owned()));
}

#[test]
fn go_pack_indexes_grouped_declarations_and_resolves_package_imports() {
    let project = Project::from_fixture("go");
    let api = parse_project_file(&project, "pkg/api.go");
    [
        ("Runner", "struct", None),
        ("Service", "interface", None),
        ("Alias", "type", None),
        ("Version", "const", None),
        ("Count", "const", None),
        ("Enabled", "var", None),
        ("Label", "var", None),
        ("Greet", "function", None),
        ("Execute", "method", Some("Runner")),
    ]
    .into_iter()
    .for_each(|(name, kind, container)| {
        assert!(api.symbols.iter().any(|symbol| {
            symbol.name == name
                && symbol.kind == kind
                && symbol.container.as_deref() == container
                && symbol.exported
        }));
    });

    let main = parse_project_file(&project, "cmd/main.go");
    assert_eq!(main.imports.len(), 5);
    let package = main
        .imports
        .iter()
        .find(|import| import.specifier == "example.com/demo/pkg")
        .unwrap();
    assert_eq!(package.resolved_path.as_deref(), Some("pkg/api.go"));
    assert_eq!(package.names.get("api").map(String::as_str), Some("*"));
    let blank = main
        .imports
        .iter()
        .find(|import| import.specifier == "example.com/demo/pkg/blank")
        .unwrap();
    assert!(blank.names.is_empty());
    let dot = main
        .imports
        .iter()
        .find(|import| import.specifier == "example.com/demo/pkg/dot")
        .unwrap();
    assert_eq!(dot.names.get("*").map(String::as_str), Some("*"));
    assert_eq!(dot.resolved_path.as_deref(), Some("pkg/dot/dot.go"));
    assert!(main.imports.iter().any(|import| {
        import.specifier == "example.com/demo/unknown" && import.resolved_path.is_none()
    }));
    assert!(main
        .imports
        .iter()
        .any(|import| import.specifier == "fmt" && import.resolved_path.is_none()));

    project.index();
    let definition =
        resolve::definition(project.root(), "cmd/main.go".into(), 13, 7, None).unwrap();
    assert_eq!(definition.locations.len(), 1);
    assert_eq!(
        definition.locations[0].path,
        project.root().join("pkg/api.go").to_string_lossy()
    );
    assert_eq!(definition.locations[0].line, 17);
    let dependencies =
        resolve::dependency_tree(project.root(), "cmd/main.go".into(), 1, "imports").unwrap();
    assert!(dependencies.edges.iter().any(|edge| edge.resolved));
    assert!(dependencies.edges.iter().any(|edge| !edge.resolved));
    assert!(store::status(project.root())
        .unwrap()
        .languages
        .contains(&"go".to_owned()));
}

#[test]
fn go_definition_prefers_symbols_in_the_current_package() {
    let project = Project::from_fixture("go");
    project.index();
    let source = std::fs::read_to_string(project.root().join("pkg/consumer.go")).unwrap();
    let line = source.lines().nth(3).unwrap();
    let column = line.rfind("samePackage").unwrap() as u32 + 1;
    let definition =
        resolve::definition(project.root(), "pkg/consumer.go".into(), 4, column, None).unwrap();
    assert_eq!(definition.locations.len(), 1);
    assert_eq!(
        definition.locations[0].path,
        project.root().join("pkg/helpers.go").to_string_lossy()
    );
    assert!(matches!(definition.confidence, super::Confidence::Exact));
}

#[test]
fn identifier_lookup_maps_utf16_columns_after_non_bmp_characters() {
    let source = "const PREFIX: &str = \"🧭\"; fn needle() {}";
    let identifier_start = source.find("needle").unwrap();
    let column = source[..identifier_start].encode_utf16().count() as u32 + 1;
    let identifier = languages::identifier_at(Path::new("sample.rs"), source, 1, column)
        .unwrap()
        .unwrap();
    assert_eq!(identifier.name, "needle");
    assert_eq!(identifier.column, column);
}

#[cfg(unix)]
#[test]
fn indexer_rejects_symlink_targets_outside_the_project() {
    use std::os::unix::fs::symlink;

    let project = Project::new();
    let outside =
        std::env::temp_dir().join(format!("grok-code-intel-outside-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&outside).unwrap();
    let outside_file = outside.join("external.py");
    std::fs::write(&outside_file, "external = True\n").unwrap();
    symlink(&outside_file, project.root().join("linked.py")).unwrap();

    project.index();
    assert!(store::file(project.root(), "linked.py").unwrap().is_none());

    std::fs::remove_dir_all(outside).unwrap();
}

#[test]
fn language_identifier_lookup_ignores_comments_strings_and_rust_lifetimes() {
    [
        (
            "sample.py",
            "# ignored\ntext = 'ignored'\nvalue = 1\n",
            1,
            5,
        ),
        (
            "sample.py",
            "# ignored\ntext = 'ignored'\nvalue = 1\n",
            2,
            11,
        ),
        (
            "sample.rs",
            "// ignored\nlet text = \"ignored\";\nfn use_it<'a>(value: &'a str) {}\n",
            1,
            5,
        ),
        (
            "sample.rs",
            "// ignored\nlet text = \"ignored\";\nfn use_it<'a>(value: &'a str) {}\n",
            2,
            15,
        ),
        (
            "sample.rs",
            "// ignored\nlet text = \"ignored\";\nfn use_it<'a>(value: &'a str) {}\n",
            3,
            12,
        ),
        (
            "sample.go",
            "// ignored\ntext := \"ignored\"\nvalue := 1\n",
            1,
            5,
        ),
        (
            "sample.go",
            "// ignored\ntext := \"ignored\"\nvalue := 1\n",
            2,
            10,
        ),
    ]
    .into_iter()
    .for_each(|(path, source, line, column)| {
        assert!(
            languages::identifier_at(Path::new(path), source, line, column)
                .unwrap()
                .is_none()
        );
    });
}

#[test]
fn typescript_pack_and_command_independent_dto_behavior_remain_unchanged() {
    let project = Project::new();
    let parsed = languages::parse_file(
        project.root(),
        "src/main.ts".into(),
        LanguageKind::TypeScript,
        "import { value as localValue } from './value';\nexport function run() { return localValue; }",
        88,
        1,
        "hash".into(),
    )
    .unwrap();
    assert_eq!(parsed.language, "typescript");
    assert!(parsed
        .symbols
        .iter()
        .any(|symbol| { symbol.name == "run" && symbol.kind == "function" && symbol.exported }));
    assert_eq!(parsed.imports.len(), 1);
    assert_eq!(
        parsed.imports[0]
            .names
            .get("localValue")
            .map(String::as_str),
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
