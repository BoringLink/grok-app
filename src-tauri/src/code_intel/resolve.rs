use super::languages::{self, IdentifierAt, LanguageKind, ParsedFile};
use super::source::{ProjectFs, MAX_FILE_BYTES};
use super::store::{self, StoredImport, StoredSymbol};
use super::{
    Confidence, DefinitionDto, DependencyEdge, DependencyNode, DependencyTreeDto, Location,
    OutlineDto, ReferencesDto, SymbolNode,
};
use crate::project_walk::{ProjectWalk, WalkEntry};
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use tree_sitter::{Node, Parser};

const MAX_REFERENCE_CANDIDATES: usize = 200;

fn read_source(project_fs: &ProjectFs, relative: &Path) -> Result<String, String> {
    project_fs
        .read_source_limited(relative)
        .map(|source| source.content)
        .map_err(|error| match error {
            super::source::ReadError::TooLarge => "source exceeds code index size limit".into(),
            super::source::ReadError::Binary => "source is binary".into(),
            super::source::ReadError::Unavailable | super::source::ReadError::InvalidUtf8 => {
                "unable to read project source".into()
            }
        })
}

pub(super) fn validate_project_path(root: &Path, raw: &str) -> Result<String, String> {
    let requested = Path::new(raw);
    if requested
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("project file path cannot contain parent traversal".into());
    }
    let candidate = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        root.join(requested)
    };
    let canonical = candidate
        .canonicalize()
        .map_err(|_| "project file is unavailable".to_string())?;
    if !canonical.starts_with(root) || !canonical.is_file() {
        return Err("project file is outside the project root".into());
    }
    canonical
        .strip_prefix(root)
        .map(|path| path.to_string_lossy().replace('\\', "/"))
        .map_err(|_| "project file is outside the project root".into())
}

pub(super) fn outline(root: &Path, relative: String) -> Result<OutlineDto, String> {
    store::touch(root)?;
    let symbols = store::symbols_for_path(root, &relative)?;
    Ok(OutlineDto {
        path: absolute_path(root, &relative),
        symbols: outline_nodes(&symbols, None, 0),
    })
}

fn outline_nodes(
    symbols: &[StoredSymbol],
    container: Option<&str>,
    depth: usize,
) -> Vec<SymbolNode> {
    if depth > 64 {
        return Vec::new();
    }
    symbols
        .iter()
        .filter(|symbol| symbol.container.as_deref() == container)
        .map(|symbol| SymbolNode {
            name: symbol.name.clone(),
            kind: symbol.kind.clone(),
            line: symbol.line,
            column: symbol.column,
            end_line: symbol.end_line,
            end_column: symbol.end_column,
            exported: symbol.exported,
            children: outline_nodes(symbols, Some(&symbol.name), depth + 1),
        })
        .collect()
}

pub(super) fn definition(
    root: &Path,
    relative: String,
    line: u32,
    column: u32,
    draft: Option<&str>,
) -> Result<DefinitionDto, String> {
    let abs = root.join(&relative);
    let project_fs = ProjectFs::open(root)?;
    let content = match draft {
        Some(content) => content.to_owned(),
        None => read_source(&project_fs, Path::new(&relative))?,
    };
    if content.len() > MAX_FILE_BYTES as usize {
        return Err("source exceeds code index size limit".into());
    }
    if content.contains('\0') {
        return Err("source is binary".into());
    }
    // A dirty buffer is parsed once here; both symbols and imports come from
    // the same tree. Parsing a large file twice costs seconds in debug builds.
    let parsed_draft = match draft {
        Some(_) => draft_parsed(root, &relative, &content)?,
        None => None,
    };
    let Some(identifier) = languages::identifier_at(&abs, &content, line, column)? else {
        return Ok(empty_definition());
    };

    // An unsupported language still means "no draft symbols", not a fallback to
    // whatever the index happened to store for this path.
    let same_file = match (&parsed_draft, draft.is_some()) {
        (Some(file), _) => stored_symbols(file, &relative),
        (None, true) => Vec::new(),
        (None, false) => store::symbols_for_path(root, &relative)?,
    };
    let local_match = same_file
        .iter()
        .filter(|symbol| symbol.name == identifier.name && before_cursor(symbol, &identifier))
        .max_by_key(|symbol| (symbol.line, symbol.column));
    if let Some(symbol) = local_match {
        return Ok(DefinitionDto {
            locations: vec![location(root, symbol)],
            confidence: Confidence::Exact,
            source: "index",
        });
    }

    let imports = match (&parsed_draft, draft.is_some()) {
        (Some(file), _) => stored_imports(file, &relative),
        (None, true) => Vec::new(),
        (None, false) => store::imports_from(root, &relative)?,
    };
    let qualified_import = identifier.qualifier.as_ref().and_then(|qualifier| {
        imports
            .iter()
            .find(|import| import.names.contains_key(qualifier))
    });
    let import = qualified_import
        .or_else(|| {
            imports
                .iter()
                .find(|import| import.names.contains_key(&identifier.name))
        })
        .or_else(|| imports.iter().find(|import| import.names.contains_key("*")));
    if let Some(import) = import {
        if let Some(target_path) = import.resolved_path.as_deref() {
            let package_qualified = identifier
                .qualifier
                .as_ref()
                .is_some_and(|qualifier| import.names.contains_key(qualifier));
            let remote = import
                .names
                .get(&identifier.name)
                .filter(|name| name.as_str() != "*")
                .map(String::as_str)
                .unwrap_or(&identifier.name);
            if remote == "default" {
                if let Ok(source) = read_source(&project_fs, Path::new(target_path)) {
                    if let Some((line, column)) =
                        languages::default_export_position(Path::new(target_path), &source)
                    {
                        return Ok(DefinitionDto {
                            locations: vec![Location {
                                path: absolute_path(root, target_path),
                                line,
                                column,
                            }],
                            confidence: Confidence::Import,
                            source: "index",
                        });
                    }
                }
            }
            let go_package = Path::new(target_path)
                .extension()
                .is_some_and(|extension| extension == "go")
                && (package_qualified || import.names.contains_key("*"));
            let symbols = if go_package {
                let parent = Path::new(target_path).parent();
                store::symbols_named(root, remote)?
                    .into_iter()
                    .filter(|symbol| Path::new(&symbol.path).parent() == parent)
                    .collect()
            } else {
                store::symbols_for_path(root, target_path)?
            };
            let locations = symbols
                .into_iter()
                .filter(|symbol| symbol.name == remote && symbol.exported)
                .map(|symbol| location(root, &symbol))
                .collect::<Vec<_>>();
            if !locations.is_empty() {
                return Ok(DefinitionDto {
                    locations,
                    confidence: Confidence::Import,
                    source: "index",
                });
            }
        }
    }

    let candidates = store::symbols_named(root, &identifier.name)?;
    let package_candidates = (languages::language_for_path(Path::new(&relative))
        == Some(LanguageKind::Go))
    .then(|| {
        let directory = Path::new(&relative).parent();
        candidates
            .iter()
            .filter(|symbol| {
                Path::new(&symbol.path).parent() == directory
                    && Path::new(&symbol.path)
                        .extension()
                        .is_some_and(|extension| extension == "go")
            })
            .cloned()
            .collect::<Vec<_>>()
    })
    .filter(|matches| !matches.is_empty());
    let same_package = package_candidates.is_some();
    let candidates = package_candidates.unwrap_or(candidates);
    let confidence = if candidates.len() == 1 {
        if same_package {
            Confidence::Exact
        } else {
            Confidence::NameMatch
        }
    } else if candidates.len() > 1 {
        Confidence::Ambiguous
    } else {
        return Ok(empty_definition());
    };
    Ok(DefinitionDto {
        locations: candidates
            .iter()
            .map(|symbol| location(root, symbol))
            .collect(),
        confidence,
        source: "index",
    })
}

fn empty_definition() -> DefinitionDto {
    DefinitionDto {
        locations: Vec::new(),
        confidence: Confidence::Exact,
        source: "index",
    }
}

fn before_cursor(symbol: &StoredSymbol, identifier: &IdentifierAt) -> bool {
    (symbol.line, symbol.column) <= (identifier.line, identifier.column)
}

fn location(root: &Path, symbol: &StoredSymbol) -> Location {
    Location {
        path: absolute_path(root, &symbol.path),
        line: symbol.line,
        column: symbol.column,
    }
}

fn absolute_path(root: &Path, relative: &str) -> String {
    root.join(relative).to_string_lossy().into_owned()
}

/// Parse an unsaved buffer once; `None` for languages the index does not read.
fn draft_parsed(root: &Path, relative: &str, source: &str) -> Result<Option<ParsedFile>, String> {
    let Some(kind) = languages::language_for_path(Path::new(relative)) else {
        return Ok(None);
    };
    draft_file(root, relative, source, kind).map(Some)
}

fn stored_symbols(file: &ParsedFile, relative: &str) -> Vec<StoredSymbol> {
    file.symbols
        .iter()
        .map(|symbol| StoredSymbol {
            path: relative.into(),
            name: symbol.name.clone(),
            kind: symbol.kind.clone(),
            container: symbol.container.clone(),
            line: symbol.line,
            column: symbol.column,
            end_line: symbol.end_line,
            end_column: symbol.end_column,
            exported: symbol.exported,
        })
        .collect()
}

fn stored_imports(file: &ParsedFile, relative: &str) -> Vec<StoredImport> {
    file.imports
        .iter()
        .map(|import| StoredImport {
            from_path: relative.into(),
            specifier: import.specifier.clone(),
            resolved_path: import.resolved_path.clone(),
            kind: import.kind.clone(),
            line: import.line,
            names: import.names.clone(),
        })
        .collect()
}

fn draft_file(
    root: &Path,
    relative: &str,
    source: &str,
    kind: LanguageKind,
) -> Result<ParsedFile, String> {
    languages::parse_file(
        root,
        relative.into(),
        kind,
        source,
        languages::FileMetadata {
            size: source.len(),
            mtime_ms: 0,
            content_hash: hex::encode(Sha256::digest(source.as_bytes())),
        },
    )
}

pub(super) fn references(
    root: &Path,
    relative: String,
    line: u32,
    column: u32,
) -> Result<ReferencesDto, String> {
    let abs = root.join(&relative);
    let project_fs = ProjectFs::open(root)?;
    let source = read_source(&project_fs, Path::new(&relative))?;
    let Some(identifier) = languages::identifier_at(&abs, &source, line, column)? else {
        return Ok(ReferencesDto {
            symbol: String::new(),
            locations: Vec::new(),
            truncated: false,
        });
    };
    // Route through process_util so Windows suppresses the console window flash.
    let output = crate::process_util::command("rg")
        .arg("--files-with-matches")
        .arg("--word-regexp")
        .arg("--fixed-strings")
        .arg("--no-messages")
        .arg("--max-filesize")
        .arg(MAX_FILE_BYTES.to_string())
        .arg("--glob")
        .arg("!*.min.js")
        .arg("--glob")
        .arg("!*.map")
        .arg("--glob")
        .arg("!node_modules/**")
        .arg("--glob")
        .arg("!.git/**")
        .arg("--glob")
        .arg("!target/**")
        .arg("--glob")
        .arg("!dist/**")
        .arg("--glob")
        .arg("!build/**")
        .arg("--")
        .arg(&identifier.name)
        .arg(root)
        .output();
    let (candidates, truncated) = match output {
        Ok(output) => {
            let mut candidates = String::from_utf8_lossy(&output.stdout)
                .lines()
                .map(PathBuf::from)
                .filter(|path| languages::language_for_path(path).is_some())
                .take(MAX_REFERENCE_CANDIDATES + 1)
                .collect::<Vec<_>>();
            let truncated = candidates.len() > MAX_REFERENCE_CANDIDATES;
            candidates.truncate(MAX_REFERENCE_CANDIDATES);
            (candidates, truncated)
        }
        // Hosts without ripgrep still get reference search through the project walk.
        Err(_) => walk_reference_candidates(root)?,
    };
    let mut locations = Vec::new();
    candidates.into_iter().for_each(|path| {
        let Ok(canonical) = path.canonicalize() else {
            return;
        };
        if !canonical.starts_with(root) {
            return;
        }
        let Some(kind) = languages::language_for_path(&canonical) else {
            return;
        };
        let Some(relative) = canonical.strip_prefix(root).ok() else {
            return;
        };
        let Ok(content) = read_source(&project_fs, relative) else {
            return;
        };
        if let Ok(found) = identifier_occurrences(kind, &content, &identifier.name) {
            let path = canonical.to_string_lossy().into_owned();
            locations.extend(found.into_iter().map(|(line, column)| Location {
                path: path.clone(),
                line,
                column,
            }));
        }
    });
    locations.sort_by(|left, right| {
        (&left.path, left.line, left.column).cmp(&(&right.path, right.line, right.column))
    });
    Ok(ReferencesDto {
        symbol: identifier.name,
        locations,
        truncated,
    })
}

fn walk_reference_candidates(root: &Path) -> Result<(Vec<PathBuf>, bool), String> {
    let mut walk = ProjectWalk::new(root, Some(50_000));
    let mut candidates = Vec::new();
    let mut truncated = false;
    for entry in walk.by_ref() {
        let WalkEntry::File { path, .. } = entry else {
            continue;
        };
        if languages::language_for_path(&path).is_none() {
            continue;
        }
        if candidates.len() >= MAX_REFERENCE_CANDIDATES {
            truncated = true;
            break;
        }
        candidates.push(path);
    }
    Ok((candidates, truncated))
}

fn identifier_occurrences(
    kind: LanguageKind,
    source: &str,
    wanted: &str,
) -> Result<Vec<(u32, u32)>, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&kind.grammar())
        .map_err(|_| "unable to initialize source grammar".to_string())?;
    let Some(tree) = parser.parse(source, None) else {
        return Ok(Vec::new());
    };
    let mut found = Vec::new();
    collect_identifier_nodes(tree.root_node(), source, wanted, &mut found);
    Ok(found)
}

fn collect_identifier_nodes(
    node: Node<'_>,
    source: &str,
    wanted: &str,
    output: &mut Vec<(u32, u32)>,
) {
    let is_rust_lifetime = std::iter::successors(Some(node), Node::parent)
        .any(|ancestor| ancestor.kind() == "lifetime");
    if is_identifier(node.kind())
        && !is_rust_lifetime
        && node
            .utf8_text(source.as_bytes())
            .is_ok_and(|name| name == wanted)
    {
        output.push(source_position(source, node.start_byte()));
    }
    let mut cursor = node.walk();
    node.children(&mut cursor)
        .for_each(|child| collect_identifier_nodes(child, source, wanted, output));
}

fn is_identifier(kind: &str) -> bool {
    matches!(
        kind,
        "identifier"
            | "type_identifier"
            | "field_identifier"
            | "property_identifier"
            | "shorthand_property_identifier"
            | "shorthand_property_identifier_pattern"
            | "jsx_identifier"
            | "scoped_identifier"
            | "scoped_type_identifier"
            | "package_identifier"
    )
}

fn source_position(source: &str, byte: usize) -> (u32, u32) {
    let prefix = &source[..byte.min(source.len())];
    let line = prefix.bytes().filter(|byte| *byte == b'\n').count() as u32 + 1;
    let column_start = prefix.rfind('\n').map_or(0, |index| index + 1);
    let column = source[column_start..prefix.len()].encode_utf16().count() as u32 + 1;
    (line, column)
}

pub(super) fn dependency_tree(
    root: &Path,
    start: String,
    depth: usize,
    direction: &str,
) -> Result<DependencyTreeDto, String> {
    if !matches!(direction, "both" | "imports" | "importedBy") {
        return Err("dependency direction must be both, imports, or importedBy".into());
    }
    let mut nodes = Vec::new();
    let mut edges = Vec::new();
    let mut visited = HashSet::new();
    let mut queued = HashSet::new();
    let mut seen_edges = HashSet::new();
    let mut queue = VecDeque::from([(start.clone(), 0usize)]);
    queued.insert(start.clone());
    let mut truncated = false;
    while let Some((current, level)) = queue.pop_front() {
        if visited.len() >= 200 {
            truncated = true;
            break;
        }
        visited.insert(current.clone());
        if let Some(file) = store::file(root, &current)? {
            nodes.push(DependencyNode {
                path: absolute_path(root, &file.path),
                language: file.language,
                kind: "file",
            });
        }
        if level >= depth {
            continue;
        }
        let outgoing = if direction == "imports" || direction == "both" {
            store::imports_from(root, &current)?
                .into_iter()
                .map(EdgeTraversal::Outgoing)
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        let incoming = if direction == "importedBy" || direction == "both" {
            store::imports_touching(root, &current)?
                .into_iter()
                .map(EdgeTraversal::Incoming)
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        outgoing.into_iter().chain(incoming).for_each(|edge| {
            let (import, next) = match edge {
                EdgeTraversal::Outgoing(import) => {
                    let next = import.resolved_path.clone();
                    (import, next)
                }
                EdgeTraversal::Incoming(import) => {
                    let next = Some(import.from_path.clone());
                    (import, next)
                }
            };
            let from = import.from_path.clone();
            let to = import.resolved_path.clone();
            let key = (
                from.clone(),
                to.clone(),
                import.specifier.clone(),
                import.kind.clone(),
                import.line,
            );
            // 双向遍历会从两端各经过同一条 import，先按身份去重再计入上限。
            if !seen_edges.insert(key) {
                return;
            }
            if edges.len() >= 400 {
                truncated = true;
                return;
            }
            edges.push(DependencyEdge {
                from_path: absolute_path(root, &from),
                to_path: to.as_deref().map(|path| absolute_path(root, path)),
                specifier: import.specifier,
                kind: import.kind,
                line: import.line,
                resolved: to.is_some(),
            });
            if let Some(next) = next {
                if !visited.contains(&next) && queued.insert(next.clone()) {
                    queue.push_back((next, level + 1));
                }
            }
        });
        if truncated && edges.len() >= 400 {
            break;
        }
    }
    Ok(DependencyTreeDto {
        root: absolute_path(root, &start),
        nodes,
        edges,
        truncated,
    })
}

enum EdgeTraversal {
    Outgoing(StoredImport),
    Incoming(StoredImport),
}
