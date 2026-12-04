use super::{ImportRecord, SymbolRecord};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tree_sitter::Node;

pub(super) fn visit(
    root: Node<'_>,
    source: &str,
    symbols: &mut Vec<SymbolRecord>,
    imports: &mut Vec<ImportRecord>,
) {
    visit_node(root, source, None, symbols, imports);
}

fn visit_node(
    node: Node<'_>,
    source: &str,
    container: Option<&str>,
    symbols: &mut Vec<SymbolRecord>,
    imports: &mut Vec<ImportRecord>,
) {
    match node.kind() {
        "use_declaration" => {
            if let Some(argument) = node.child_by_field_name("argument") {
                let mut records = Vec::new();
                flatten_use_tree(
                    text(argument, source).unwrap_or_default(),
                    &[],
                    &mut records,
                );
                records.into_iter().for_each(|(specifier, local, remote)| {
                    imports.push(import_record(
                        node,
                        specifier,
                        BTreeMap::from([(local, remote)]),
                        "use",
                        source,
                    ));
                });
            }
            return;
        }
        "mod_item" => {
            if node.child_by_field_name("body").is_none() {
                if let Some(name) = node
                    .child_by_field_name("name")
                    .and_then(|name| text(name, source))
                {
                    imports.push(import_record(
                        node,
                        name.to_owned(),
                        BTreeMap::from([(name.to_owned(), "*".into())]),
                        "mod",
                        source,
                    ));
                }
                return;
            }
        }
        "impl_item" => {
            let impl_type = node
                .child_by_field_name("type")
                .and_then(|node| text(node, source))
                .map(type_name);
            if let Some(body) = node.child_by_field_name("body") {
                let mut cursor = body.walk();
                body.named_children(&mut cursor).for_each(|child| {
                    visit_node(child, source, impl_type.as_deref(), symbols, imports);
                });
            }
            return;
        }
        _ => {}
    }

    let declaration = match node.kind() {
        "function_item" | "function_signature_item" => Some(("function", "method")),
        "struct_item" | "union_item" => Some(("struct", "struct")),
        "enum_item" => Some(("enum", "enum")),
        "trait_item" => Some(("trait", "trait")),
        "const_item" => Some(("const", "const")),
        "static_item" => Some(("static", "static")),
        "type_item" => Some(("type", "type")),
        "macro_definition" => Some(("macro", "macro")),
        _ => None,
    };
    if let Some((module_kind, method_kind)) = declaration {
        if let Some(name_node) = node.child_by_field_name("name") {
            if let Some(name) = text(name_node, source) {
                let kind = if matches!(node.kind(), "function_item" | "function_signature_item")
                    && container.is_some()
                {
                    method_kind
                } else {
                    module_kind
                };
                let visibility = (0..node.child_count())
                    .filter_map(|index| node.child(index))
                    .find(|child| child.kind() == "visibility_modifier")
                    .and_then(|visibility| text(visibility, source));
                let (line, column) = super::source_position(source, node.start_byte());
                let (end_line, end_column) = super::source_position(source, node.end_byte());
                // 索引按 crate 可见性处理，不细分 pub 的作用域限制。
                symbols.push(SymbolRecord {
                    name: name.to_owned(),
                    kind: kind.to_owned(),
                    container: container.map(str::to_owned),
                    line,
                    column,
                    end_line,
                    end_column,
                    exported: visibility.is_some_and(|value| value.starts_with("pub")),
                });
                if node.kind() == "trait_item" {
                    if let Some(body) = node.child_by_field_name("body") {
                        let mut cursor = body.walk();
                        body.named_children(&mut cursor).for_each(|child| {
                            visit_node(child, source, Some(name), symbols, imports);
                        });
                    }
                    return;
                }
            }
        }
        if matches!(node.kind(), "function_item" | "function_signature_item") {
            return;
        }
    }

    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .for_each(|child| visit_node(child, source, container, symbols, imports));
}

fn import_record(
    node: Node<'_>,
    specifier: String,
    names: BTreeMap<String, String>,
    kind: &str,
    source: &str,
) -> ImportRecord {
    ImportRecord {
        specifier,
        resolved_path: None,
        kind: kind.to_owned(),
        line: super::source_position(source, node.start_byte()).0,
        names,
    }
}

fn text<'a>(node: Node<'_>, source: &'a str) -> Option<&'a str> {
    node.utf8_text(source.as_bytes()).ok()
}

fn type_name(value: &str) -> String {
    value
        .split('<')
        .next()
        .unwrap_or(value)
        .trim_start_matches(['&', '*', ' '])
        .split("::")
        .last()
        .unwrap_or(value)
        .to_owned()
}

fn flatten_use_tree(value: &str, prefix: &[String], records: &mut Vec<(String, String, String)>) {
    let value = value.trim().trim_end_matches(';').trim();
    if let Some(open) = top_level_group(value) {
        let base = value[..open]
            .trim()
            .trim_end_matches(':')
            .trim_end_matches(':');
        let mut next_prefix = prefix.to_vec();
        if !base.is_empty() {
            next_prefix.extend(path_parts(base));
        }
        if let Some(close) = matching_brace(value, open) {
            split_use_list(&value[open + 1..close])
                .into_iter()
                .for_each(|item| {
                    flatten_use_tree(item, &next_prefix, records);
                });
        }
        return;
    }
    let (path, alias) = value
        .split_once(" as ")
        .map(|(path, alias)| (path.trim(), Some(alias.trim())))
        .unwrap_or((value, None));
    let mut full_path = prefix.to_vec();
    full_path.extend(path_parts(path));
    if full_path.is_empty() {
        return;
    }
    let leaf = full_path.last().cloned().unwrap_or_default();
    let local = alias.map(str::to_owned).unwrap_or_else(|| {
        if leaf == "self" && full_path.len() > 1 {
            full_path[full_path.len() - 2].clone()
        } else {
            leaf.clone()
        }
    });
    let remote = if leaf == "*" { "*".into() } else { leaf };
    records.push((full_path.join("::"), local, remote));
}

fn top_level_group(value: &str) -> Option<usize> {
    value
        .char_indices()
        .find(|(_, character)| *character == '{')
        .map(|(index, _)| index)
}

fn matching_brace(value: &str, open: usize) -> Option<usize> {
    let mut depth = 0usize;
    value
        .char_indices()
        .skip(open)
        .find_map(|(index, character)| {
            match character {
                '{' => depth += 1,
                '}' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return Some(index);
                    }
                }
                _ => {}
            }
            None
        })
}

fn split_use_list(value: &str) -> Vec<&str> {
    let mut depth = 0usize;
    let mut start = 0usize;
    let mut parts = Vec::new();
    value
        .char_indices()
        .for_each(|(index, character)| match character {
            '{' => depth += 1,
            '}' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                parts.push(value[start..index].trim());
                start = index + 1;
            }
            _ => {}
        });
    let tail = value[start..].trim();
    if !tail.is_empty() {
        parts.push(tail);
    }
    parts
}

fn path_parts(value: &str) -> Vec<String> {
    value
        .trim()
        .trim_start_matches("::")
        .split("::")
        .filter(|part| !part.is_empty())
        .map(|part| part.trim().to_owned())
        .collect()
}

pub(super) fn resolve_import_path(
    root: &Path,
    from_path: &Path,
    specifier: &str,
    kind: &str,
) -> Option<String> {
    let parts = path_parts(specifier);
    if kind == "mod" {
        return module_file(root, &module_directory(from_path), &parts.join("/"));
    }
    let (base, parts) = rust_import_base(root, from_path, parts)?;
    (1..=parts.len())
        .rev()
        .find_map(|length| module_file(root, &base, &parts[..length].join("/")))
}

fn rust_import_base(
    root: &Path,
    from_path: &Path,
    mut parts: Vec<String>,
) -> Option<(PathBuf, Vec<String>)> {
    let first = parts.first().map(String::as_str)?;
    match first {
        "crate" => {
            parts.remove(0);
            Some((crate_root(root, from_path)?, parts))
        }
        "self" => {
            parts.remove(0);
            Some((root.join(module_directory(from_path)), parts))
        }
        "super" => {
            let mut base = root.join(module_directory(from_path));
            while parts.first().is_some_and(|part| part == "super") {
                parts.remove(0);
                if !base.pop() || !base.starts_with(root) {
                    return None;
                }
            }
            Some((base, parts))
        }
        _ => Some((crate_root(root, from_path)?, parts)),
    }
}

fn crate_root(root: &Path, from_path: &Path) -> Option<PathBuf> {
    let candidates = ["src/lib.rs", "src/main.rs", "lib.rs", "main.rs"]
        .into_iter()
        .map(PathBuf::from)
        .filter(|path| project_file(root, path).is_some())
        .collect::<Vec<_>>();
    if candidates.iter().any(|path| path == from_path) {
        return root.join(from_path).parent().map(Path::to_path_buf);
    }
    match candidates.as_slice() {
        [path] => root.join(path).parent().map(Path::to_path_buf),
        _ => None,
    }
}

fn module_directory(from_path: &Path) -> PathBuf {
    let parent = from_path.parent().unwrap_or_else(|| Path::new(""));
    let stem = from_path
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    if matches!(stem, "lib" | "main" | "mod") {
        parent.to_path_buf()
    } else {
        parent.join(stem)
    }
}

fn module_file(root: &Path, base: &Path, module: &str) -> Option<String> {
    let file = base.join(format!("{module}.rs"));
    let directory = base.join(module).join("mod.rs");
    let file_result = project_file(root, &file);
    let directory_result = project_file(root, &directory);
    match (file_result, directory_result) {
        (Some(_), Some(_)) => None,
        (Some(path), None) | (None, Some(path)) => Some(path),
        (None, None) => None,
    }
}

fn project_file(root: &Path, path: &Path) -> Option<String> {
    let candidate = if path.is_absolute() {
        path.to_path_buf()
    } else {
        root.join(path)
    };
    let canonical = candidate.canonicalize().ok()?;
    if !canonical.starts_with(root) || !canonical.is_file() {
        return None;
    }
    canonical
        .strip_prefix(root)
        .ok()
        .map(|relative| relative.to_string_lossy().replace('\\', "/"))
}
