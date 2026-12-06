use super::{ImportRecord, SymbolRecord};
use std::collections::BTreeMap;
use std::path::Path;
use tree_sitter::Node;

pub(super) fn visit(
    root: Node<'_>,
    source: &str,
    symbols: &mut Vec<SymbolRecord>,
    imports: &mut Vec<ImportRecord>,
) {
    visit_node(root, source, symbols, imports);
}

fn visit_node(
    node: Node<'_>,
    source: &str,
    symbols: &mut Vec<SymbolRecord>,
    imports: &mut Vec<ImportRecord>,
) {
    match node.kind() {
        "import_declaration" => {
            collect_nodes(node, "import_spec", &mut |spec| {
                if let Some(import) = import_record(spec, source) {
                    imports.push(import);
                }
            });
            return;
        }
        "function_declaration" => {
            if let Some(name_node) = node.child_by_field_name("name") {
                push_symbol(node, name_node, "function", None, source, symbols);
            }
            return;
        }
        "method_declaration" => {
            if let (Some(name_node), Some(receiver)) = (
                node.child_by_field_name("name"),
                node.child_by_field_name("receiver"),
            ) {
                let container = receiver_type(receiver, source);
                push_symbol(
                    node,
                    name_node,
                    "method",
                    container.as_deref(),
                    source,
                    symbols,
                );
            }
            return;
        }
        "type_declaration" => {
            collect_type_symbols(node, source, symbols);
            return;
        }
        "const_declaration" => {
            collect_nodes(node, "const_spec", &mut |spec| {
                collect_value_symbols(spec, "const", source, symbols);
            });
            return;
        }
        "var_declaration" => {
            collect_nodes(node, "var_spec", &mut |spec| {
                collect_value_symbols(spec, "var", source, symbols);
            });
            return;
        }
        _ => {}
    }
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .for_each(|child| visit_node(child, source, symbols, imports));
}

fn collect_type_symbols(node: Node<'_>, source: &str, symbols: &mut Vec<SymbolRecord>) {
    collect_nodes(node, "type_spec", &mut |spec| {
        let Some(name_node) = spec.child_by_field_name("name") else {
            return;
        };
        let kind = spec
            .child_by_field_name("type")
            .map(|ty| match ty.kind() {
                "struct_type" => "struct",
                "interface_type" => "interface",
                "type_alias" => "type",
                _ => "type",
            })
            .unwrap_or("type");
        push_symbol(spec, name_node, kind, None, source, symbols);
    });
    collect_nodes(node, "type_alias", &mut |alias| {
        if let Some(name_node) = alias.child_by_field_name("name") {
            push_symbol(alias, name_node, "type", None, source, symbols);
        }
    });
}

fn collect_value_symbols(
    spec: Node<'_>,
    kind: &str,
    source: &str,
    symbols: &mut Vec<SymbolRecord>,
) {
    let names = (0..spec.child_count())
        .filter(|index| spec.field_name_for_child(*index as u32) == Some("name"))
        .filter_map(|index| spec.child(index))
        .collect::<Vec<_>>();
    names.into_iter().for_each(|name_node| {
        push_symbol(spec, name_node, kind, None, source, symbols);
    });
}

fn push_symbol(
    declaration: Node<'_>,
    name_node: Node<'_>,
    kind: &str,
    container: Option<&str>,
    source: &str,
    symbols: &mut Vec<SymbolRecord>,
) {
    let Ok(name) = name_node.utf8_text(source.as_bytes()) else {
        return;
    };
    let (line, column) = super::source_position(source, declaration.start_byte());
    let (end_line, end_column) = super::source_position(source, declaration.end_byte());
    symbols.push(SymbolRecord {
        name: name.to_owned(),
        kind: kind.to_owned(),
        container: container.map(str::to_owned),
        line,
        column,
        end_line,
        end_column,
        exported: name.chars().next().is_some_and(char::is_uppercase),
    });
}

fn receiver_type(receiver: Node<'_>, source: &str) -> Option<String> {
    let mut cursor = receiver.walk();
    let receiver_type = receiver
        .named_children(&mut cursor)
        .find(|child| child.kind() == "parameter_declaration")
        .and_then(|parameter| parameter.child_by_field_name("type"))
        .and_then(|node| node.utf8_text(source.as_bytes()).ok())
        .map(|value| {
            value
                .trim_start_matches(['*', '&', ' '])
                .split('<')
                .next()
                .unwrap_or(value)
                .split('.')
                .next_back()
                .unwrap_or(value)
                .to_owned()
        });
    receiver_type
}

fn import_record(spec: Node<'_>, source: &str) -> Option<ImportRecord> {
    let path = spec
        .child_by_field_name("path")?
        .utf8_text(source.as_bytes())
        .ok()?;
    let specifier = unquote(path);
    let alias = spec.child_by_field_name("name");
    let mut names = BTreeMap::new();
    match alias.map(|node| node.kind()) {
        Some("blank_identifier") => {}
        Some("dot") => {
            names.insert("*".into(), "*".into());
        }
        Some(_) => {
            if let Some(local) = alias.and_then(|node| node.utf8_text(source.as_bytes()).ok()) {
                names.insert(local.to_owned(), "*".into());
            }
        }
        None => {
            if let Some(local) = specifier.rsplit('/').next() {
                names.insert(local.to_owned(), "*".into());
            }
        }
    }
    Some(ImportRecord {
        specifier,
        resolved_path: None,
        kind: "static".into(),
        line: super::source_position(source, spec.start_byte()).0,
        names,
    })
}

fn unquote(value: &str) -> String {
    value
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .or_else(|| {
            value
                .strip_prefix('`')
                .and_then(|value| value.strip_suffix('`'))
        })
        .unwrap_or(value)
        .to_owned()
}

fn collect_nodes(node: Node<'_>, kind: &str, visit: &mut impl FnMut(Node<'_>)) {
    if node.kind() == kind {
        visit(node);
        return;
    }
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .for_each(|child| collect_nodes(child, kind, visit));
}

pub(super) fn resolve_import_path(root: &Path, specifier: &str) -> Option<String> {
    let module = module_path(root)?;
    let suffix = if specifier == module {
        ""
    } else {
        specifier.strip_prefix(&format!("{module}/"))?
    };
    if suffix.split('/').any(|part| matches!(part, "." | "..")) {
        return None;
    }
    let directory = root.join(suffix);
    let canonical = directory.canonicalize().ok()?;
    if !canonical.starts_with(root) || !canonical.is_dir() {
        return None;
    }
    let mut files = std::fs::read_dir(&canonical)
        .ok()?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "go"))
        .filter_map(|path| project_file(root, &path))
        .collect::<Vec<_>>();
    files.sort();
    files.into_iter().next()
}

fn module_path(root: &Path) -> Option<String> {
    let contents = std::fs::read_to_string(root.join("go.mod")).ok()?;
    contents.lines().find_map(|line| {
        let line = line.split("//").next().unwrap_or_default().trim();
        let mut fields = line.split_whitespace();
        if fields.next()? != "module" {
            return None;
        }
        let value = fields.next()?;
        Some(value.trim_matches(['"', '\'']).to_owned())
    })
}

fn project_file(root: &Path, path: &Path) -> Option<String> {
    let canonical = path.canonicalize().ok()?;
    if !canonical.starts_with(root) || !canonical.is_file() {
        return None;
    }
    canonical
        .strip_prefix(root)
        .ok()
        .map(|relative| relative.to_string_lossy().replace('\\', "/"))
}
