use super::{ImportRecord, SymbolRecord};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tree_sitter::Node;

struct PackageRoot {
    prefix: String,
    path: PathBuf,
}

#[derive(Clone, Copy)]
enum Scope<'a> {
    Module,
    Class(&'a str),
    Function,
}

pub(super) fn visit(
    root: Node<'_>,
    source: &str,
    symbols: &mut Vec<SymbolRecord>,
    imports: &mut Vec<ImportRecord>,
) {
    visit_scope(root, source, Scope::Module, symbols, imports);
}

fn visit_scope(
    node: Node<'_>,
    source: &str,
    scope: Scope<'_>,
    symbols: &mut Vec<SymbolRecord>,
    imports: &mut Vec<ImportRecord>,
) {
    if matches!(node.kind(), "import_statement" | "import_from_statement") {
        imports.extend(import_records(node, source));
    }
    match node.kind() {
        "decorated_definition" => {
            if let Some(definition) = node.child_by_field_name("definition") {
                visit_scope(definition, source, scope, symbols, imports);
            }
            return;
        }
        "class_definition" => {
            if matches!(scope, Scope::Function) {
                if let Some(body) = node.child_by_field_name("body") {
                    visit_scope(body, source, Scope::Function, symbols, imports);
                }
                return;
            }
            if let Some(name_node) = node.child_by_field_name("name") {
                if let Ok(name) = name_node.utf8_text(source.as_bytes()) {
                    let container = match scope {
                        Scope::Class(parent) => Some(parent),
                        Scope::Module => None,
                        Scope::Function => unreachable!(),
                    };
                    push_symbol(node, name_node, name, "class", container, source, symbols);
                    if let Some(body) = node.child_by_field_name("body") {
                        visit_scope(body, source, Scope::Class(name), symbols, imports);
                    }
                }
            }
            return;
        }
        "function_definition" => {
            if let (Some(name_node), Scope::Module | Scope::Class(_)) =
                (node.child_by_field_name("name"), scope)
            {
                if let Ok(name) = name_node.utf8_text(source.as_bytes()) {
                    let (kind, container) = match scope {
                        Scope::Class(class) => ("method", Some(class)),
                        Scope::Module => ("function", None),
                        Scope::Function => unreachable!(),
                    };
                    push_symbol(node, name_node, name, kind, container, source, symbols);
                }
            }
            if let Some(body) = node.child_by_field_name("body") {
                visit_scope(body, source, Scope::Function, symbols, imports);
            }
            return;
        }
        "assignment" if matches!(scope, Scope::Module) => {
            if let Some(target) = node.child_by_field_name("left") {
                collect_assignment_symbols(node, target, source, symbols);
            }
        }
        _ => {}
    }
    let mut cursor = node.walk();
    node.children(&mut cursor)
        .for_each(|child| visit_scope(child, source, scope, symbols, imports));
}

fn collect_assignment_symbols(
    declaration: Node<'_>,
    target: Node<'_>,
    source: &str,
    symbols: &mut Vec<SymbolRecord>,
) {
    match target.kind() {
        "identifier" => {
            if let Ok(name) = target.utf8_text(source.as_bytes()) {
                push_symbol(declaration, target, name, "var", None, source, symbols);
            }
        }
        "pattern_list" | "tuple_pattern" | "list_pattern" | "splat_pattern"
        | "list_splat_pattern" => {
            let mut cursor = target.walk();
            target.children(&mut cursor).for_each(|child| {
                collect_assignment_symbols(declaration, child, source, symbols);
            });
        }
        _ => {}
    }
}

fn push_symbol(
    declaration: Node<'_>,
    name_node: Node<'_>,
    name: &str,
    kind: &str,
    container: Option<&str>,
    source: &str,
    symbols: &mut Vec<SymbolRecord>,
) {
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
        exported: !name_node
            .utf8_text(source.as_bytes())
            .is_ok_and(|value| value.starts_with('_')),
    });
}

fn import_records(node: Node<'_>, source: &str) -> Vec<ImportRecord> {
    let mut records = Vec::new();
    match node.kind() {
        "import_statement" => {
            node.named_children(&mut node.walk()).for_each(|child| {
                if child.kind() == "aliased_import" {
                    let Some(imported) = child.child_by_field_name("name") else {
                        return;
                    };
                    let Some(specifier) = text(imported, source) else {
                        return;
                    };
                    let local = child
                        .child_by_field_name("alias")
                        .and_then(|alias| text(alias, source))
                        .map(str::to_owned)
                        .unwrap_or_else(|| first_module_component(specifier));
                    records.push(import_record(
                        node,
                        specifier,
                        BTreeMap::from([(local, "*".to_owned())]),
                        source,
                    ));
                } else if child.kind() == "dotted_name" {
                    if let Some(specifier) = text(child, source) {
                        records.push(import_record(
                            node,
                            specifier,
                            BTreeMap::from([(first_module_component(specifier), "*".to_owned())]),
                            source,
                        ));
                    }
                }
            });
        }
        "import_from_statement" => {
            let Some(module) = node.child_by_field_name("module_name") else {
                return records;
            };
            let Some(specifier) = text(module, source) else {
                return records;
            };
            let mut names = BTreeMap::new();
            (0..node.child_count())
                .filter_map(|index| {
                    node.child(index)
                        .map(|child| (node.field_name_for_child(index as u32), child))
                })
                .filter(|(field, _)| *field != Some("module_name"))
                .for_each(|(_, child)| match child.kind() {
                    "aliased_import" => {
                        if let Some(remote) = child
                            .child_by_field_name("name")
                            .and_then(|name| text(name, source))
                        {
                            let local = child
                                .child_by_field_name("alias")
                                .and_then(|alias| text(alias, source))
                                .map(str::to_owned)
                                .unwrap_or_else(|| first_module_component(remote));
                            names.insert(local, first_module_component(remote));
                        }
                    }
                    "dotted_name" => {
                        if let Some(remote) = text(child, source) {
                            let local = first_module_component(remote);
                            names.insert(local.clone(), local);
                        }
                    }
                    "wildcard_import" => {
                        names.insert("*".into(), "*".into());
                    }
                    _ => {}
                });
            if names.is_empty() {
                records.push(import_record(node, specifier, names, source));
            } else {
                names.into_iter().for_each(|(local, remote)| {
                    records.push(import_record(
                        node,
                        specifier,
                        BTreeMap::from([(local, remote)]),
                        source,
                    ));
                });
            }
        }
        _ => {}
    }
    records
}

fn import_record(
    node: Node<'_>,
    specifier: &str,
    names: BTreeMap<String, String>,
    source: &str,
) -> ImportRecord {
    ImportRecord {
        specifier: specifier.to_owned(),
        resolved_path: None,
        kind: "static".into(),
        line: super::source_position(source, node.start_byte()).0,
        names,
    }
}

fn text<'a>(node: Node<'_>, source: &'a str) -> Option<&'a str> {
    node.utf8_text(source.as_bytes()).ok()
}

fn first_module_component(name: &str) -> String {
    name.split('.').next().unwrap_or(name).to_owned()
}

pub(super) fn resolve_import_path(
    root: &Path,
    from_path: &Path,
    specifier: &str,
    names: &BTreeMap<String, String>,
) -> Option<String> {
    let (relative, module) = relative_module(from_path, specifier)?;
    let module_parts = module
        .split('.')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();
    let package_roots = if relative {
        vec![PackageRoot {
            prefix: String::new(),
            path: relative_package_root(root, from_path, specifier)?,
        }]
    } else {
        python_package_roots(root)
    };
    package_roots.into_iter().find_map(|package_root| {
        let module_parts = strip_package_prefix(&module_parts, &package_root.prefix)?;
        let module_base = module_parts
            .iter()
            .fold(package_root.path.clone(), |base, part| base.join(part));
        let submodule = names
            .values()
            .find(|remote| remote.as_str() != "*")
            .and_then(|remote| remote.split('.').next())
            .and_then(|remote| resolve_module(root, &module_base, &[remote]));
        submodule.or_else(|| resolve_module(root, &package_root.path, &module_parts))
    })
}

fn strip_package_prefix<'a>(parts: &[&'a str], prefix: &str) -> Option<Vec<&'a str>> {
    let prefix_parts = prefix
        .split('.')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();
    if parts.len() < prefix_parts.len()
        || !parts
            .iter()
            .zip(prefix_parts.iter())
            .all(|(part, prefix)| part == prefix)
    {
        return None;
    }
    Some(parts[prefix_parts.len()..].to_vec())
}

fn relative_module<'a>(from_path: &Path, specifier: &'a str) -> Option<(bool, &'a str)> {
    let leading_dots = specifier
        .chars()
        .take_while(|character| *character == '.')
        .count();
    if leading_dots == 0 {
        return Some((false, specifier));
    }
    let package_dir = from_path.parent()?;
    let mut relative_root = package_dir.to_path_buf();
    for _ in 1..leading_dots {
        if !relative_root.pop() {
            return None;
        }
    }
    let module = &specifier[leading_dots..];
    (!relative_root.as_os_str().is_empty()).then_some((true, module))
}

fn relative_package_root(root: &Path, from_path: &Path, specifier: &str) -> Option<PathBuf> {
    let leading_dots = specifier
        .chars()
        .take_while(|character| *character == '.')
        .count();
    if leading_dots == 0 {
        return None;
    }
    let mut package_dir = root.join(from_path.parent()?);
    for _ in 1..leading_dots {
        if !package_dir.pop() {
            return None;
        }
    }
    package_dir
        .canonicalize()
        .ok()
        .filter(|path| path.starts_with(root))
}

fn resolve_module(root: &Path, package_root: &Path, module_parts: &[&str]) -> Option<String> {
    let mut base = package_root.to_path_buf();
    module_parts.iter().for_each(|part| base.push(part));
    let package_candidates = [base.join("__init__.py"), base.join("__init__.pyi")];
    let mut candidates = package_candidates.to_vec();
    candidates.extend([base.with_extension("py"), base.with_extension("pyi")]);
    candidates
        .into_iter()
        .find_map(|candidate| project_file(root, &candidate))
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

fn python_package_roots(root: &Path) -> Vec<PackageRoot> {
    let mut roots = vec![PackageRoot {
        prefix: String::new(),
        path: root.to_path_buf(),
    }];
    let pyproject = root.join("pyproject.toml");
    if let Ok(contents) = std::fs::read_to_string(pyproject) {
        if let Ok(config) = toml::from_str::<toml::Value>(&contents) {
            let setuptools = config.get("tool").and_then(|tool| tool.get("setuptools"));
            if let Some(package_dir) = setuptools
                .and_then(|setuptools| setuptools.get("package-dir"))
                .and_then(toml::Value::as_table)
            {
                package_dir.iter().for_each(|(prefix, path)| {
                    if let Some(path) = path.as_str() {
                        roots.push(PackageRoot {
                            prefix: prefix.clone(),
                            path: root.join(path),
                        });
                    }
                });
            }
            if let Some(where_values) = setuptools
                .and_then(|setuptools| setuptools.get("packages"))
                .and_then(|packages| packages.get("find"))
                .and_then(|find| find.get("where"))
                .and_then(toml::Value::as_array)
            {
                where_values
                    .iter()
                    .filter_map(toml::Value::as_str)
                    .for_each(|path| {
                        roots.push(PackageRoot {
                            prefix: String::new(),
                            path: root.join(path),
                        });
                    });
            }
            if let Some(packages) = config
                .get("tool")
                .and_then(|tool| tool.get("poetry"))
                .and_then(|poetry| poetry.get("packages"))
                .and_then(toml::Value::as_array)
            {
                packages
                    .iter()
                    .filter_map(|package| package.get("from").and_then(toml::Value::as_str))
                    .for_each(|path| {
                        roots.push(PackageRoot {
                            prefix: String::new(),
                            path: root.join(path),
                        });
                    });
            }
        }
    }
    let setup_cfg = root.join("setup.cfg");
    if let Ok(contents) = std::fs::read_to_string(setup_cfg) {
        roots.extend(setup_cfg_roots(root, &contents));
    }
    let mut roots = roots
        .into_iter()
        .filter_map(|root_mapping| {
            let path = root_mapping.path.canonicalize().ok()?;
            (path.starts_with(root) && path.is_dir()).then_some(PackageRoot {
                prefix: root_mapping.prefix,
                path,
            })
        })
        .collect::<Vec<_>>();
    roots.sort_by_key(|mapping| std::cmp::Reverse(mapping.prefix.len()));
    roots
}

fn setup_cfg_roots(root: &Path, contents: &str) -> Vec<PackageRoot> {
    let mut section = String::new();
    let mut roots = Vec::new();
    let mut package_dir_continuation = false;
    contents.lines().for_each(|line| {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            section = trimmed[1..trimmed.len() - 1].to_ascii_lowercase();
            package_dir_continuation = false;
        } else if section == "options" {
            if let Some((key, value)) = trimmed.split_once('=') {
                if key.trim().eq_ignore_ascii_case("package_dir") {
                    package_dir_continuation = value.trim().is_empty();
                    if let Some(mapping) = parse_package_dir_mapping(root, value) {
                        roots.push(mapping);
                    }
                } else if package_dir_continuation
                    && line.chars().next().is_some_and(char::is_whitespace)
                {
                    if let Some(mapping) = parse_package_dir_mapping(root, trimmed) {
                        roots.push(mapping);
                    }
                } else {
                    package_dir_continuation = false;
                }
            } else if package_dir_continuation
                && line.chars().next().is_some_and(char::is_whitespace)
            {
                if let Some(mapping) = parse_package_dir_mapping(root, trimmed) {
                    roots.push(mapping);
                }
            }
        } else if section == "options.packages.find"
            && trimmed.to_ascii_lowercase().starts_with("where")
        {
            if let Some((_, value)) = trimmed.split_once('=') {
                parse_config_paths(value).into_iter().for_each(|path| {
                    roots.push(PackageRoot {
                        prefix: String::new(),
                        path: root.join(path),
                    });
                });
            }
        }
    });
    roots
}

fn parse_package_dir_mapping(root: &Path, value: &str) -> Option<PackageRoot> {
    let value = value.trim();
    let (prefix, path) = value
        .split_once('=')
        .map(|(prefix, path)| (prefix.trim(), path.trim()))
        .unwrap_or(("", value));
    let prefix = prefix.trim_matches(['"', '\'']).to_owned();
    let path = path.trim_matches(['"', '\'']);
    (!path.is_empty()).then(|| PackageRoot {
        prefix,
        path: root.join(path),
    })
}

fn parse_config_paths(value: &str) -> Vec<String> {
    value
        .split(|character: char| character == ',' || character.is_whitespace())
        .map(|part| part.trim_matches(['"', '\'', '=']))
        .filter(|part| !part.is_empty())
        .map(str::to_owned)
        .collect()
}
