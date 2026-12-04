use serde::Serialize;
use std::collections::BTreeMap;
use std::path::Path;
use tree_sitter::{Language, Node, Parser};

mod go;
mod python;
mod rust;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum LanguageKind {
    TypeScript,
    Tsx,
    JavaScript,
    Jsx,
    Python,
    Rust,
    Go,
}

impl LanguageKind {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::TypeScript => "typescript",
            Self::Tsx => "tsx",
            Self::JavaScript => "javascript",
            Self::Jsx => "jsx",
            Self::Python => "python",
            Self::Rust => "rust",
            Self::Go => "go",
        }
    }

    pub(super) fn grammar(self) -> Language {
        match self {
            Self::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Self::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Self::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            Self::Jsx => tree_sitter_javascript::LANGUAGE.into(),
            Self::Python => tree_sitter_python::LANGUAGE.into(),
            Self::Rust => tree_sitter_rust::LANGUAGE.into(),
            Self::Go => tree_sitter_go::LANGUAGE.into(),
        }
    }
}

pub(super) fn language_for_path(path: &Path) -> Option<LanguageKind> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "ts" | "mts" | "cts" => Some(LanguageKind::TypeScript),
        "tsx" => Some(LanguageKind::Tsx),
        "js" | "mjs" | "cjs" => Some(LanguageKind::JavaScript),
        "jsx" => Some(LanguageKind::Jsx),
        "py" | "pyi" => Some(LanguageKind::Python),
        "rs" => Some(LanguageKind::Rust),
        "go" => Some(LanguageKind::Go),
        _ => None,
    }
}

#[derive(Debug, Clone)]
pub(super) struct SymbolRecord {
    pub name: String,
    pub kind: String,
    pub container: Option<String>,
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub exported: bool,
}

#[derive(Debug, Clone)]
pub(super) struct ImportRecord {
    pub specifier: String,
    pub resolved_path: Option<String>,
    pub kind: String,
    pub line: u32,
    pub names: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub(super) struct ParsedFile {
    pub path: String,
    pub language: String,
    pub size: usize,
    pub mtime_ms: u64,
    pub content_hash: String,
    pub symbols: Vec<SymbolRecord>,
    pub imports: Vec<ImportRecord>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct IdentifierAt {
    pub name: String,
    pub qualifier: Option<String>,
    pub line: u32,
    pub column: u32,
}

fn parser(kind: LanguageKind) -> Result<Parser, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&kind.grammar())
        .map_err(|_| "unable to initialize source grammar".to_string())?;
    Ok(parser)
}

pub(super) fn parse_file(
    root: &Path,
    path: String,
    kind: LanguageKind,
    source: &str,
    size: usize,
    mtime_ms: u64,
    content_hash: String,
) -> Result<ParsedFile, String> {
    let mut parser = parser(kind)?;
    let tree = parser
        .parse(source, None)
        .ok_or_else(|| "unable to parse source file".to_string())?;
    let mut symbols = Vec::new();
    let mut imports = Vec::new();
    match kind {
        LanguageKind::TypeScript
        | LanguageKind::Tsx
        | LanguageKind::JavaScript
        | LanguageKind::Jsx => {
            visit_nodes(
                tree.root_node(),
                source,
                None,
                false,
                &mut symbols,
                &mut imports,
            );
        }
        LanguageKind::Python => python::visit(tree.root_node(), source, &mut symbols, &mut imports),
        LanguageKind::Rust => rust::visit(tree.root_node(), source, &mut symbols, &mut imports),
        LanguageKind::Go => go::visit(tree.root_node(), source, &mut symbols, &mut imports),
    }
    imports.iter_mut().for_each(|import| {
        import.resolved_path = match kind {
            LanguageKind::TypeScript
            | LanguageKind::Tsx
            | LanguageKind::JavaScript
            | LanguageKind::Jsx => resolve_import_path(root, Path::new(&path), &import.specifier),
            LanguageKind::Python => python::resolve_import_path(
                root,
                Path::new(&path),
                &import.specifier,
                &import.names,
            ),
            LanguageKind::Rust => {
                rust::resolve_import_path(root, Path::new(&path), &import.specifier, &import.kind)
            }
            LanguageKind::Go => go::resolve_import_path(root, &import.specifier),
        };
    });
    Ok(ParsedFile {
        path,
        language: kind.name().into(),
        size,
        mtime_ms,
        content_hash,
        symbols,
        imports,
    })
}

fn visit_nodes(
    node: Node<'_>,
    source: &str,
    container: Option<&str>,
    exported_context: bool,
    symbols: &mut Vec<SymbolRecord>,
    imports: &mut Vec<ImportRecord>,
) {
    let is_export = exported_context || node.kind() == "export_statement";
    if let Some((name, kind, declaration)) = declaration(node, source) {
        let (line, column) = source_position(source, declaration.start_byte());
        let (end_line, end_column) = source_position(source, declaration.end_byte());
        symbols.push(SymbolRecord {
            name: name.clone(),
            kind,
            container: container.map(str::to_owned),
            line,
            column,
            end_line,
            end_column,
            exported: is_export && container.is_none(),
        });
        let next_container = Some(name.as_str());
        let mut cursor = declaration.walk();
        declaration.children(&mut cursor).for_each(|child| {
            visit_nodes(child, source, next_container, is_export, symbols, imports);
        });
    } else {
        if let Some(import) = import_record(node, source) {
            imports.push(import);
        }
        let mut cursor = node.walk();
        node.children(&mut cursor).for_each(|child| {
            visit_nodes(child, source, container, is_export, symbols, imports);
        });
    }
}

fn declaration<'tree>(node: Node<'tree>, source: &str) -> Option<(String, String, Node<'tree>)> {
    let name_node = match node.kind() {
        "function_declaration"
        | "generator_function_declaration"
        | "class_declaration"
        | "abstract_class_declaration"
        | "interface_declaration"
        | "type_alias_declaration"
        | "enum_declaration"
        | "method_definition"
        | "method_signature"
        | "variable_declarator" => node.child_by_field_name("name"),
        _ => None,
    }?;
    let name = name_node.utf8_text(source.as_bytes()).ok()?.to_owned();
    let kind = match node.kind() {
        "function_declaration" | "generator_function_declaration" => "function",
        "class_declaration" | "abstract_class_declaration" => "class",
        "interface_declaration" => "interface",
        "type_alias_declaration" => "type",
        "enum_declaration" => "enum",
        "method_definition" | "method_signature" => "method",
        "variable_declarator" => variable_kind(node, source),
        _ => return None,
    };
    Some((name, kind.into(), node))
}

fn variable_kind(node: Node<'_>, source: &str) -> &'static str {
    let parent = node.parent();
    if parent.is_some_and(|parent| {
        parent.kind() == "lexical_declaration"
            && parent
                .utf8_text(source.as_bytes())
                .is_ok_and(|text| text.trim_start().starts_with("const"))
    }) {
        "const"
    } else {
        "var"
    }
}

fn import_record(node: Node<'_>, source: &str) -> Option<ImportRecord> {
    let kind = match node.kind() {
        "import_statement" => "static",
        "export_statement" if node.child_by_field_name("source").is_some() => "re-export",
        "call_expression" => {
            let function = node.child_by_field_name("function")?;
            if function.kind() == "import" {
                "dynamic"
            } else if function.kind() == "identifier"
                && function.utf8_text(source.as_bytes()).ok()? == "require"
            {
                "static"
            } else {
                return None;
            }
        }
        _ => return None,
    };
    let specifier_node = if node.kind() == "call_expression" {
        node.child_by_field_name("arguments")
            .and_then(|arguments| arguments.named_child(0))
            .filter(|argument| argument.kind() == "string")
    } else {
        node.child_by_field_name("source")
    }?;
    let specifier = unquote(specifier_node.utf8_text(source.as_bytes()).ok()?);
    let names = import_bindings(node, source);
    Some(ImportRecord {
        specifier,
        resolved_path: None,
        kind: kind.into(),
        line: source_position(source, node.start_byte()).0,
        names,
    })
}

fn import_bindings(node: Node<'_>, source: &str) -> BTreeMap<String, String> {
    let mut names = BTreeMap::new();
    let mut visit = |child: Node<'_>| {
        if child.kind() == "import_specifier" {
            let remote = child
                .child_by_field_name("name")
                .and_then(|name| name.utf8_text(source.as_bytes()).ok());
            let local = child
                .child_by_field_name("alias")
                .and_then(|alias| alias.utf8_text(source.as_bytes()).ok())
                .or(remote);
            if let (Some(local), Some(remote)) = (local, remote) {
                names.insert(local.into(), remote.into());
            }
        } else if child.kind() == "namespace_import" {
            if let Some(identifier) = named_identifier(child, source) {
                names.insert(identifier, "*".into());
            }
        }
    };
    let mut cursor = node.walk();
    node.children(&mut cursor).for_each(|child| {
        walk_import_nodes(child, &mut visit);
    });
    if let Some(clause) = node.child_by_field_name("import_clause") {
        let mut cursor = clause.walk();
        clause.children(&mut cursor).for_each(|child| {
            if child.kind() == "identifier" {
                if let Ok(name) = child.utf8_text(source.as_bytes()) {
                    names.insert(name.to_owned(), "default".into());
                }
            }
        });
    }
    names
}

fn walk_import_nodes(node: Node<'_>, visit: &mut impl FnMut(Node<'_>)) {
    visit(node);
    let mut cursor = node.walk();
    node.children(&mut cursor)
        .for_each(|child| walk_import_nodes(child, visit));
}

fn named_identifier(node: Node<'_>, source: &str) -> Option<String> {
    if node.kind() == "identifier" {
        return node.utf8_text(source.as_bytes()).ok().map(str::to_owned);
    }
    let mut cursor = node.walk();
    let identifier = node
        .children(&mut cursor)
        .find_map(|child| named_identifier(child, source));
    identifier
}

fn unquote(value: &str) -> String {
    value
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .or_else(|| {
            value
                .strip_prefix('\'')
                .and_then(|value| value.strip_suffix('\''))
        })
        .unwrap_or(value)
        .to_owned()
}

fn source_position(source: &str, byte: usize) -> (u32, u32) {
    let prefix = &source[..byte.min(source.len())];
    let line = prefix.bytes().filter(|byte| *byte == b'\n').count() as u32 + 1;
    let column_start = prefix.rfind('\n').map_or(0, |index| index + 1);
    let column = source[column_start..prefix.len()].encode_utf16().count() as u32 + 1;
    (line, column)
}

pub(super) fn identifier_at(
    path: &Path,
    source: &str,
    line: u32,
    column: u32,
) -> Result<Option<IdentifierAt>, String> {
    let Some(kind) = language_for_path(path) else {
        return Ok(None);
    };
    let mut parser = parser(kind)?;
    let Some(tree) = parser.parse(source, None) else {
        return Ok(None);
    };
    let Some(line_text) = source.lines().nth(line.saturating_sub(1) as usize) else {
        return Ok(None);
    };
    let utf16_column = column.saturating_sub(1) as usize;
    let byte_column = line_text
        .char_indices()
        .scan(0usize, |units, (byte, ch)| {
            let start = *units;
            *units += ch.len_utf16();
            Some((start, *units, byte))
        })
        .find(|(start, end, _)| utf16_column >= *start && utf16_column < *end)
        .map(|(_, _, byte)| byte)
        .unwrap_or(line_text.len());
    let line_start = source
        .split_inclusive('\n')
        .take(line.saturating_sub(1) as usize)
        .map(str::len)
        .sum::<usize>();
    let byte = line_start + byte_column;
    let root = tree.root_node();
    let offset = byte.min(source.len().saturating_sub(1));
    let Some(mut node) = root.descendant_for_byte_range(offset, offset.saturating_add(1)) else {
        return Ok(None);
    };
    while !is_identifier(node.kind()) {
        let Some(parent) = node.parent() else {
            return Ok(None);
        };
        node = parent;
    }
    if kind == LanguageKind::Rust
        && std::iter::successors(Some(node), Node::parent)
            .any(|ancestor| ancestor.kind() == "lifetime")
    {
        return Ok(None);
    }
    let name = node
        .utf8_text(source.as_bytes())
        .map_err(|_| "unable to read identifier")?
        .to_owned();
    let (start_line, start_column) = source_position(source, node.start_byte());
    let qualifier_node = match (kind, node.kind()) {
        (LanguageKind::Go, "field_identifier") => node
            .parent()
            .filter(|parent| parent.kind() == "selector_expression")
            .and_then(|parent| parent.child_by_field_name("operand")),
        (LanguageKind::Python, "identifier") => node
            .parent()
            .filter(|parent| parent.kind() == "attribute")
            .filter(|parent| {
                parent
                    .child_by_field_name("attribute")
                    .is_some_and(|attribute| attribute.start_byte() == node.start_byte())
            })
            .and_then(|parent| parent.child_by_field_name("object")),
        _ => None,
    };
    let qualifier = qualifier_node
        .and_then(|operand| operand.utf8_text(source.as_bytes()).ok())
        .map(|operand| operand.split('.').next().unwrap_or(operand).to_owned());
    Ok(Some(IdentifierAt {
        name,
        qualifier,
        line: start_line,
        column: start_column,
    }))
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

pub(super) fn resolve_import_path(
    root: &Path,
    from_path: &Path,
    specifier: &str,
) -> Option<String> {
    let specifier_path = Path::new(specifier);
    if !specifier.starts_with('.') || specifier_path.is_absolute() {
        return None;
    }
    let parent = from_path.parent().unwrap_or_else(|| Path::new(""));
    let target = root.join(parent).join(specifier_path);
    let candidates = [
        target.clone(),
        target.with_extension("ts"),
        target.with_extension("tsx"),
        target.with_extension("js"),
        target.with_extension("jsx"),
        target.with_extension("mts"),
        target.with_extension("cts"),
        target.join("index.ts"),
        target.join("index.tsx"),
        target.join("index.js"),
        target.join("index.jsx"),
    ];
    candidates.into_iter().find_map(|candidate| {
        let canonical = candidate.canonicalize().ok()?;
        if !canonical.starts_with(root) || !canonical.is_file() {
            return None;
        }
        canonical
            .strip_prefix(root)
            .ok()
            .map(|relative| relative.to_string_lossy().replace('\\', "/"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_extensions_and_index_files() {
        let root =
            std::env::temp_dir().join(format!("code-intel-resolve-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("lib")).unwrap();
        let root = root.canonicalize().unwrap();
        std::fs::write(root.join("lib/index.ts"), "export const value = 1;").unwrap();
        let resolved = resolve_import_path(&root, Path::new("src/main.ts"), "../lib");
        assert_eq!(resolved.as_deref(), Some("lib/index.ts"));
        let _ = std::fs::remove_dir_all(root);
    }
}
