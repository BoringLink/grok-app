//! BOR-245 against a temporary git repository: a land reaches only the
//! sessions whose effective scope it touched, `task_scope` declares the
//! area, and the worktree's changed files feed the observed scope.

use std::sync::Arc;

use super::agent::AgentScope;
use super::land::{land_task, worktree_changed_files};
use super::notice_i18n::NoticeKey;
use super::notify::{compose, RunningTaskSession};
use super::open_project;
use super::tests_land::{add, commit, scratch_repo, set_status, start_in_worktree, S1, S2};
use super::types::TaskStatus;
use super::ProjectTasks;
use crate::test_support::TestAppHome;

const S3: &str = "session-three";

fn running(tasks: &ProjectTasks, sid: &str) -> RunningTaskSession {
    tasks
        .running_task_sessions()
        .unwrap()
        .into_iter()
        .find(|s| s.session_id == sid)
        .unwrap()
}

/// Reads and acknowledges whatever is pending, so the cursor sits at head.
fn drain(tasks: &ProjectTasks, sid: &str) {
    let me = running(tasks, sid);
    let notice = tasks.pending_notice(&me).unwrap();
    tasks.ack_notice(&me, &notice).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_land_is_pushed_only_to_sessions_whose_scope_it_touched() {
    let home = TestAppHome::new("task-notify-land");
    let repo = scratch_repo(&home);
    let tasks = open_project(&repo.to_string_lossy())
        .unwrap()
        .with_liveness(Arc::new(|_: &str| true));

    let one = add(&tasks, "Auth");
    let two = add(&tasks, "Login page");
    let three = add(&tasks, "Billing");
    let wt1 = start_in_worktree(&tasks, &repo, &one, S1, "t-1-auth");
    let _wt2 = start_in_worktree(&tasks, &repo, &two, S2, "t-2-login");
    let _wt3 = start_in_worktree(&tasks, &repo, &three, S3, "t-3-billing");

    let scope = tasks
        .agent_scope(
            S2,
            "T-2",
            AgentScope {
                area: vec!["./src/auth/".into(), "src/auth/".into(), " ".into()],
            },
        )
        .unwrap()
        .value;
    assert_eq!(scope.declared, vec!["src/auth/".to_string()]);
    tasks
        .agent_scope(
            S3,
            "T-3",
            AgentScope {
                area: vec!["billing/".into()],
            },
        )
        .unwrap();
    let err = tasks
        .agent_scope(
            S3,
            "T-3",
            AgentScope {
                area: vec!["../etc".into()],
            },
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    let err = tasks
        .agent_scope(S1, "T-2", AgentScope::default())
        .unwrap_err();
    assert_eq!(err.code(), "already_claimed");

    for sid in [S1, S2, S3] {
        drain(&tasks, sid);
    }

    std::fs::create_dir_all(wt1.join("src/auth")).unwrap();
    commit(&wt1, "src/auth/token.rs", "fn token() {}\n");
    assert_eq!(
        worktree_changed_files(&wt1.to_string_lossy(), None),
        Some(Vec::new()),
        "without a start commit only uncommitted changes count"
    );
    std::fs::write(wt1.join("notes.md"), "wip\n").unwrap();
    assert_eq!(
        worktree_changed_files(&wt1.to_string_lossy(), None),
        Some(vec!["notes.md".to_string()])
    );
    std::fs::remove_file(wt1.join("notes.md")).unwrap();

    set_status(&tasks, S1, "T-1", TaskStatus::InReview);
    let landed = land_task(&tasks, S1, "T-1").await.unwrap();
    assert_eq!(landed.touched_files, vec!["src/auth/token.rs".to_string()]);

    let s2 = running(&tasks, S2);
    let notice = tasks.pending_notice(&s2).unwrap();
    assert_eq!(notice.lines.len(), 1, "{notice:?}");
    assert_eq!(notice.lines[0].key, NoticeKey::LandOverlap);
    let text = compose("en", &s2.key, &notice.lines).unwrap();
    assert!(
        text.contains("T-1 landed and touched files in your scope: src/auth/token.rs."),
        "{text}"
    );
    tasks.ack_notice(&s2, &notice).unwrap();
    assert!(tasks
        .pending_notice(&running(&tasks, S2))
        .unwrap()
        .lines
        .is_empty());

    let s3 = running(&tasks, S3);
    let unrelated = tasks.pending_notice(&s3).unwrap();
    assert!(unrelated.lines.is_empty(), "{unrelated:?}");
    assert!(unrelated.scanned_to > s3.cursor.unwrap_or(0));

    let s1 = running(&tasks, S1);
    assert!(
        tasks.pending_notice(&s1).unwrap().lines.is_empty(),
        "a session is never told about its own land"
    );
}

#[test]
fn catch_up_delivers_relevant_changes_once_and_never_an_empty_summary() {
    let home = TestAppHome::new("task-notify-catch-up");
    let repo = scratch_repo(&home);
    let tasks = open_project(&repo.to_string_lossy())
        .unwrap()
        .with_liveness(Arc::new(|_: &str| true));
    let blocker = add(&tasks, "Schema");
    let mine = add(&tasks, "Login");
    let _wt = start_in_worktree(&tasks, &repo, &mine, S2, "t-2-login");
    drain(&tasks, S2);

    assert_eq!(tasks.catch_up(S2, "T-2", "en").unwrap(), None);
    assert_eq!(tasks.catch_up_session(S2, "en").unwrap(), None);

    tasks
        .add_blocker(
            &super::types::Actor::User,
            &mine.id,
            tasks.resolve(&mine.id).unwrap().version,
            &blocker.id,
        )
        .unwrap();
    let text = tasks.catch_up(S2, "T-2", "en").unwrap().unwrap();
    assert!(text.contains("The blockers of T-2 changed."), "{text}");

    tasks
        .update(
            &super::types::Actor::User,
            &blocker.id,
            tasks.resolve(&blocker.id).unwrap().version,
            super::types::TaskPatch {
                status: Some(TaskStatus::Done),
                ..Default::default()
            },
        )
        .unwrap();
    let text = tasks.catch_up_session(S2, "en").unwrap().unwrap();
    assert!(
        text.contains("Blocker T-1 changed status or landed."),
        "{text}"
    );
    assert!(
        text.contains("task_changes"),
        "points to the pull tool: {text}"
    );
    assert_eq!(
        tasks.catch_up(S2, "T-2", "en").unwrap(),
        None,
        "cursor advanced"
    );

    tasks
        .update(
            &super::types::Actor::User,
            &mine.id,
            tasks.resolve(&mine.id).unwrap().version,
            super::types::TaskPatch {
                title: Some("Login v2".into()),
                ..Default::default()
            },
        )
        .unwrap();
    set_status(&tasks, S2, "T-2", TaskStatus::InReview);
    let text = tasks.catch_up(S2, "T-2", "en").unwrap().unwrap();
    assert!(text.contains("T-2 was edited (title)."), "{text}");
    assert_eq!(
        tasks.catch_up(S1, "T-2", "en").unwrap(),
        None,
        "not S1's task"
    );
}

#[test]
fn changed_files_since_the_start_commit_include_committed_and_untracked() {
    let home = TestAppHome::new("task-notify-files");
    let repo = scratch_repo(&home);
    let start = super::tests_land::git(&repo, &["rev-parse", "HEAD"]);
    commit(&repo, "a.txt", "a\n");
    std::fs::write(repo.join("b.txt"), "b\n").unwrap();
    std::fs::write(repo.join("README.md"), "changed\n").unwrap();
    assert_eq!(
        worktree_changed_files(&repo.to_string_lossy(), Some(&start)),
        Some(vec![
            "README.md".to_string(),
            "a.txt".to_string(),
            "b.txt".to_string()
        ])
    );
    assert_eq!(worktree_changed_files("/nonexistent/repo", None), None);
}
