//! `POST /v1/sessions` extensions: the new chat's own model / effort /
//! permission mode, and `createWorktree` (the host creates the checkout).

use std::path::{Path, PathBuf};

use axum::http::StatusCode;

use super::*;
use crate::test_support::TestAppHome;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = crate::process_util::command("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn repo_project(home: &TestAppHome) -> (PathBuf, store::Project) {
    let mut settings = store::load_settings();
    settings.session_data_mode = "independent".into();
    store::save_settings(&settings).unwrap();
    let repo = home.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    git(&repo, &["config", "user.name", "Test"]);
    std::fs::write(repo.join("README.md"), "test\n").unwrap();
    git(&repo, &["add", "README.md"]);
    git(
        &repo,
        &[
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "-m",
            "initial",
        ],
    );
    let project = store::add_project(repo.to_string_lossy().to_string(), true).unwrap();
    (repo, project)
}

fn body(project: &store::Project) -> CreateSessionBody {
    CreateSessionBody {
        project_path: Some(project.path.clone()),
        title: Some("Fix login".into()),
        prompt: "go".into(),
        ..CreateSessionBody::default()
    }
}

fn session(id: &str) -> SessionMeta {
    store::load_sessions_index()
        .into_iter()
        .find(|s| s.id == id)
        .unwrap()
}

#[test]
fn old_bodies_still_parse_and_new_fields_are_optional() {
    let old: CreateSessionBody =
        serde_json::from_str(r#"{"projectPath":"/p","prompt":"hi","worktreePath":"/w"}"#).unwrap();
    assert!(!old.create_worktree);
    assert_eq!(old.model, None);
    let new: CreateSessionBody = serde_json::from_str(
        r#"{"projectPath":"/p","prompt":"hi","createWorktree":true,"worktreeName":"feat/wt",
            "model":"grok-4","effort":"high","permissionMode":"plan","providerId":"official"}"#,
    )
    .unwrap();
    assert!(new.create_worktree);
    assert_eq!(new.worktree_name.as_deref(), Some("feat/wt"));
    assert_eq!(new.permission_mode.as_deref(), Some("plan"));
}

#[test]
fn prefs_are_shape_checked() {
    let ok = parse_create_prefs(&CreateSessionBody {
        model: Some(" grok-4 ".into()),
        effort: Some("high".into()),
        permission_mode: Some("acceptEdits".into()),
        provider_id: Some("relay.one".into()),
        ..CreateSessionBody::default()
    })
    .unwrap();
    assert_eq!(
        ok,
        SessionPrefs {
            model_id: Some("grok-4".into()),
            provider_id: Some("relay.one".into()),
            effort: Some("high".into()),
            permission_policy: Some("acceptEdits".into()),
        }
    );
    assert!(parse_create_prefs(&CreateSessionBody::default())
        .unwrap()
        .is_empty());
    for bad in [
        CreateSessionBody {
            permission_mode: Some("yolo".into()),
            ..CreateSessionBody::default()
        },
        CreateSessionBody {
            effort: Some("very high".into()),
            ..CreateSessionBody::default()
        },
        CreateSessionBody {
            model: Some("a\nb".into()),
            ..CreateSessionBody::default()
        },
        CreateSessionBody {
            model: Some("m".repeat(201)),
            ..CreateSessionBody::default()
        },
        CreateSessionBody {
            provider_id: Some("../x".into()),
            ..CreateSessionBody::default()
        },
    ] {
        assert!(parse_create_prefs(&bad).is_err(), "{bad:?}");
    }
}

#[tokio::test]
async fn create_writes_model_effort_and_permission_onto_the_new_chat() {
    let home = TestAppHome::new("session-api-create-prefs");
    let (_repo, project) = repo_project(&home);

    let (code, result) = execute_create(
        CreateSessionBody {
            model: Some("grok-code-fast".into()),
            effort: Some("low".into()),
            permission_mode: Some("plan".into()),
            ..body(&project)
        },
        |sid, _prompt| async move { TurnResult::started(sid) },
        |_| {},
    )
    .await;

    assert_eq!(code, StatusCode::OK, "{:?}", result.message);
    let row = session(&result.session_id);
    assert_eq!(row.model_id.as_deref(), Some("grok-code-fast"));
    assert_eq!(row.effort.as_deref(), Some("low"));
    assert_eq!(row.permission_policy.as_deref(), Some("plan"));
    assert_eq!(row.worktree_path, None);
    let effective = store::resolve_composer_prefs(None, Some(&result.session_id));
    assert_eq!(effective.model_id, "grok-code-fast");
    assert_eq!(effective.permission_policy, "plan");
}

#[tokio::test]
async fn create_worktree_makes_a_branch_off_the_main_checkout_and_binds_it() {
    let home = TestAppHome::new("session-api-create-worktree");
    let (repo, project) = repo_project(&home);

    let (code, result) = execute_create(
        CreateSessionBody {
            create_worktree: true,
            ..body(&project)
        },
        |sid, _prompt| async move { TurnResult::started(sid) },
        |_| {},
    )
    .await;

    assert_eq!(code, StatusCode::OK, "{:?}", result.message);
    let row = session(&result.session_id);
    let path = row.worktree_path.clone().expect("bound worktree");
    assert_eq!(row.worktree_branch.as_deref(), Some("fix/login"));
    assert_eq!(
        git(Path::new(&path), &["branch", "--show-current"]),
        "fix/login"
    );
    assert!(crate::commands::app_worktree_row_for_path(&path).is_some());
    let app_row = crate::commands::app_worktree_row_for_path(&path).unwrap();
    assert_eq!(app_row.name, "fix-login");

    let (code, named) = execute_create(
        CreateSessionBody {
            create_worktree: true,
            worktree_name: Some("feat/custom-wt".into()),
            ..body(&project)
        },
        |sid, _prompt| async move { TurnResult::started(sid) },
        |_| {},
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(
        session(&named.session_id).worktree_branch.as_deref(),
        Some("feat/custom-wt")
    );

    // 显式合法 git 分支名（即使不带类型前缀，如 `my-custom-branch`）原样保留。
    let (code, plain_branch) = execute_create(
        CreateSessionBody {
            create_worktree: true,
            worktree_name: Some("my-custom-branch".into()),
            ..body(&project)
        },
        |sid, _prompt| async move { TurnResult::started(sid) },
        |_| {},
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{:?}", plain_branch.message);
    assert_eq!(
        session(&plain_branch.session_id).worktree_branch.as_deref(),
        Some("my-custom-branch")
    );

    // 省略 worktreeName 与 title 时从 prompt 提炼干净分支（去 `- ` 与虚词，加 type 前缀）。
    let (code, prompted) = execute_create(
        CreateSessionBody {
            title: None,
            prompt:
                "- Refactor the naming of worktree and branch when create a session with worktree creation in Grok App."
                    .into(),
            create_worktree: true,
            ..body(&project)
        },
        |sid, _prompt| async move { TurnResult::started(sid) },
        |_| {},
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{:?}", prompted.message);
    let prompt_row = session(&prompted.session_id);
    assert_eq!(
        prompt_row.worktree_branch.as_deref(),
        Some("refactor/naming-worktree-branch-create-session")
    );
    assert_eq!(prompt_row.title, "Refactor the naming…");

    for row in [
        row,
        session(&named.session_id),
        session(&plain_branch.session_id),
        prompt_row,
    ] {
        crate::commands::remove_created_worktree(row.worktree_path.as_deref().unwrap()).unwrap();
    }
    assert_eq!(git(&repo, &["branch", "--list", "fix/login"]), "");
}

#[tokio::test]
#[cfg(unix)]
async fn create_worktree_llm_naming_uses_task_branch_and_title() {
    use std::os::unix::fs::PermissionsExt;

    let home = TestAppHome::new("session-api-create-llm-naming");
    let (_repo, project) = repo_project(&home);
    let script = home.path().join("fake-grok-naming.sh");
    std::fs::write(
        &script,
        r#"#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "grok 1.0.116"
  exit 0
fi
printf '{"structuredOutput":{"title":"Close focused terminal tabs on Cmd+W","branch":"fix/terminal-cmd-w-close"}}\n'
"#,
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut settings = store::load_settings();
    settings.session_data_mode = "independent".into();
    settings.manual_cli_path = Some(script.to_string_lossy().into_owned());
    settings.provider_id = None;
    settings.model_id = None;
    store::save_settings(&settings).unwrap();

    let (code, result) = execute_create_with_naming(
        CreateSessionBody {
            title: None,
            prompt:
                "After opening a terminal in the panel, Cmd + W should close the terminal if the terminal is focused."
                    .into(),
            create_worktree: true,
            ..body(&project)
        },
        |sid, _prompt| async move { TurnResult::started(sid) },
        |_| {},
        true,
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{:?}", result.message);
    let row = session(&result.session_id);
    assert_eq!(
        row.worktree_branch.as_deref(),
        Some("fix/terminal-cmd-w-close"),
        "session API createWorktree must use LLM task branch"
    );
    assert_eq!(row.title, "Close focused terminal tabs on Cmd+W");
    assert_eq!(
        git(
            Path::new(row.worktree_path.as_deref().unwrap()),
            &["branch", "--show-current"]
        ),
        "fix/terminal-cmd-w-close"
    );
    crate::commands::remove_created_worktree(row.worktree_path.as_deref().unwrap()).unwrap();

    // 显式 title 与显式 worktreeName 仍然优先，不被 LLM 覆盖。
    let (code, explicit) = execute_create_with_naming(
        CreateSessionBody {
            title: Some("Custom session title".into()),
            create_worktree: true,
            worktree_name: Some("feat/keep-explicit".into()),
            ..body(&project)
        },
        |sid, _prompt| async move { TurnResult::started(sid) },
        |_| {},
        true,
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{:?}", explicit.message);
    let explicit_row = session(&explicit.session_id);
    assert_eq!(
        explicit_row.worktree_branch.as_deref(),
        Some("feat/keep-explicit")
    );
    assert_eq!(explicit_row.title, "Custom session title");
    crate::commands::remove_created_worktree(explicit_row.worktree_path.as_deref().unwrap())
        .unwrap();
}

#[tokio::test]
async fn create_worktree_is_refused_without_side_effects() {
    let home = TestAppHome::new("session-api-create-worktree-refused");
    let (repo, project) = repo_project(&home);
    let plain = home.path().join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    let not_git = store::add_project(plain.to_string_lossy().to_string(), true).unwrap();

    let cases = [
        (
            CreateSessionBody {
                create_worktree: true,
                worktree_path: Some(repo.to_string_lossy().to_string()),
                ..body(&project)
            },
            "mutually exclusive",
        ),
        (
            CreateSessionBody {
                worktree_name: Some("wt".into()),
                ..body(&project)
            },
            "needs createWorktree",
        ),
        (
            CreateSessionBody {
                create_worktree: true,
                worktree_name: Some("bad name".into()),
                ..body(&project)
            },
            "worktreeName must be a valid git branch name",
        ),
        (
            CreateSessionBody {
                create_worktree: true,
                worktree_name: Some("feat//foo".into()),
                ..body(&project)
            },
            "worktreeName must be a valid git branch name",
        ),
        (
            CreateSessionBody {
                create_worktree: true,
                worktree_name: Some("feat/a..b".into()),
                ..body(&project)
            },
            "worktreeName must be a valid git branch name",
        ),
        (
            CreateSessionBody {
                create_worktree: true,
                worktree_name: Some(".hidden".into()),
                ..body(&project)
            },
            "worktreeName must be a valid git branch name",
        ),
        (
            CreateSessionBody {
                create_worktree: true,
                ..body(&not_git)
            },
            "needs a git repository",
        ),
        (
            CreateSessionBody {
                create_worktree: true,
                permission_mode: Some("yolo".into()),
                ..body(&project)
            },
            "permissionMode",
        ),
    ];
    for (body, expected) in cases {
        let (code, result) = execute_create(
            body,
            |_sid, _prompt| async { unreachable!("dispatch") },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::BAD_REQUEST);
        let message = result.message.unwrap_or_default();
        assert!(message.contains(expected), "{expected}: {message}");
    }
    assert!(store::load_sessions_index().is_empty());
    let worktrees = git(&repo, &["worktree", "list", "--porcelain"]);
    assert_eq!(worktrees.matches("worktree ").count(), 1, "{worktrees}");
}
