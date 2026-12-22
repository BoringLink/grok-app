//! `task_land` against temporary git repositories: the fast-forward, its
//! typed refusals, the per-project serialization, and the pre-claim rule
//! that waits for a blocker's branch to land.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::agent::{AgentPatch, AgentUpdate};
use super::land::land_task;
use super::store::{ClaimRequest, NewTaskWorktree};
use super::types::*;
use super::{open_project, ProjectTasks};
use crate::test_support::TestAppHome;

pub(super) const S1: &str = "session-one";
pub(super) const S2: &str = "session-two";

pub(super) fn git(dir: &Path, args: &[&str]) -> String {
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

/// Commits `file` with `content` in `dir`. Signing stays off: a scratch repo
/// has no key even when the machine sets `commit.gpgsign`.
pub(super) fn commit(dir: &Path, file: &str, content: &str) -> String {
    std::fs::write(dir.join(file), content).unwrap();
    git(dir, &["add", file]);
    git(
        dir,
        &["-c", "commit.gpgsign=false", "commit", "-q", "-m", file],
    );
    git(dir, &["rev-parse", "HEAD"])
}

pub(super) fn scratch_repo(home: &TestAppHome) -> PathBuf {
    let repo = home.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    git(&repo, &["config", "user.name", "Test"]);
    // Windows 默认 core.autocrlf 会把检出内容改成 CRLF，断言的 LF 内容会失配。
    git(&repo, &["config", "core.autocrlf", "false"]);
    commit(&repo, "README.md", "test\n");
    repo
}

pub(super) fn add(tasks: &ProjectTasks, title: &str) -> Task {
    tasks
        .create(
            &Actor::User,
            NewTask {
                title: title.into(),
                ..NewTask::default()
            },
        )
        .unwrap()
}

pub(super) fn session(id: &str) -> Actor {
    Actor::Session {
        session_id: id.into(),
    }
}

/// A linked worktree on a new `branch` from `main`, claimed for `session` as
/// a task session start records it.
pub(super) fn start_in_worktree(
    tasks: &ProjectTasks,
    repo: &Path,
    task: &Task,
    session_id: &str,
    branch: &str,
) -> PathBuf {
    let path = repo.with_file_name(format!("wt-{branch}"));
    git(
        repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            branch,
            path.to_str().unwrap(),
        ],
    );
    tasks
        .claim_with(
            ClaimRequest {
                claimant: session_id,
                actor: &Actor::User,
                preclaim_by: None,
                worktree: Some(&NewTaskWorktree {
                    worktree_path: path.to_string_lossy().to_string(),
                    branch: branch.into(),
                    base_branch: "main".into(),
                    owned: true,
                    start: None,
                }),
            },
            &task.id,
        )
        .unwrap();
    path
}

pub(super) fn set_status(tasks: &ProjectTasks, session_id: &str, key: &str, status: TaskStatus) {
    let version = tasks.agent_get(session_id, key).unwrap().row.version;
    tasks
        .agent_update(
            session_id,
            key,
            AgentUpdate {
                version,
                patch: AgentPatch {
                    status: Some(status),
                    ..AgentPatch::default()
                },
                ..AgentUpdate::default()
            },
        )
        .unwrap();
}

pub(super) fn finish_done(tasks: &ProjectTasks, session_id: &str, key: &str, started: &[&str]) {
    let row = tasks.agent_get(session_id, key).unwrap().row;
    let version = if row.land_state == Some(LandState::Landed) && row.handoff_note.is_none() {
        tasks
            .agent_handoff(
                session_id,
                key,
                super::agent::AgentHandoff {
                    version: row.version,
                    summary: "landed".into(),
                    ..Default::default()
                },
            )
            .unwrap()
            .value
            .version
    } else {
        row.version
    };
    tasks
        .agent_update(
            session_id,
            key,
            AgentUpdate {
                version,
                patch: AgentPatch {
                    status: Some(TaskStatus::Done),
                    ..AgentPatch::default()
                },
                review: Some("passed".into()),
                started: Some(started.iter().map(|s| s.to_string()).collect()),
            },
        )
        .unwrap();
}

struct Repo {
    _home: TestAppHome,
    repo: PathBuf,
    tasks: ProjectTasks,
}

fn setup(label: &str) -> Repo {
    let home = TestAppHome::new(label);
    let repo = scratch_repo(&home);
    let tasks = open_project(&repo.to_string_lossy())
        .unwrap()
        .with_liveness(Arc::new(|_: &str| true));
    Repo {
        _home: home,
        repo,
        tasks,
    }
}

/// T-1 in review in its own worktree, with one commit on its branch.
fn reviewed_task(r: &Repo) -> (Task, PathBuf, String) {
    let task = add(&r.tasks, "Add login");
    let wt = start_in_worktree(&r.tasks, &r.repo, &task, S1, "t-1-add-login");
    let head = commit(&wt, "login.txt", "login\n");
    set_status(&r.tasks, S1, "T-1", TaskStatus::InReview);
    (task, wt, head)
}

#[tokio::test(flavor = "multi_thread")]
async fn land_fast_forwards_the_base_branch_in_the_main_checkout() {
    let r = setup("task-land-ok");
    let (task, _wt, head) = reviewed_task(&r);

    let landed = land_task(&r.tasks, S1, "T-1").await.unwrap();

    assert_eq!(landed.commit, head);
    assert_eq!(git(&r.repo, &["rev-parse", "main"]), head);
    assert_eq!(
        std::fs::read_to_string(r.repo.join("login.txt")).unwrap(),
        "login\n",
        "the main checkout's files follow the fast-forward"
    );
    assert_eq!(landed.task.land_state, Some(LandState::Landed));
    assert_eq!(
        landed.task.status,
        TaskStatus::InReview,
        "done stays the agent's step"
    );
    let last = r.tasks.history(&task.id).unwrap().pop().unwrap();
    assert_eq!(last.action, HistoryAction::Landed);
    assert_eq!(last.actor, session(S1));
    assert_eq!(last.changes[0].field, "land");
    assert_eq!(last.changes[0].to["commit"], head);
    assert_eq!(last.changes[0].to["base"], "main");

    // ADR 0010: the land is also in the project change record, with the
    // base commit it produced.
    let entry = r.tasks.ledger_after(0, 1000).unwrap().pop().unwrap();
    assert_eq!(entry.kind, "landed");
    assert_eq!(entry.task_id.as_deref(), Some(task.id.as_str()));
    assert_eq!(entry.payload[0]["to"]["commit"], head);
}

#[test]
fn the_main_checkout_must_still_be_on_the_base_right_before_the_merge() {
    let home = TestAppHome::new("task-land-head-recheck");
    let repo = scratch_repo(&home);
    let main = repo.to_str().unwrap();
    let base_commit = git(&repo, &["rev-parse", "main"]);
    assert_eq!(
        super::land::main_still_on(main, "main", &base_commit),
        Ok(())
    );

    let moved = commit(&repo, "other.txt", "other\n");
    assert!(matches!(
        super::land::main_still_on(main, "main", &base_commit),
        Err(super::land::LandRefusal::BaseMoved(_))
    ));

    git(&repo, &["checkout", "-q", "-b", "side"]);
    let err = super::land::main_still_on(main, "main", &moved).unwrap_err();
    assert!(
        matches!(&err, super::land::LandRefusal::Conflict(m) if m.contains("switched from main to side")),
        "{err:?}"
    );
    git(&repo, &["checkout", "-q", "--detach"]);
    assert!(matches!(
        super::land::main_still_on(main, "main", &moved),
        Err(super::land::LandRefusal::Conflict(_))
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn land_refuses_a_main_checkout_with_tracked_changes_but_not_untracked_files() {
    let r = setup("task-land-dirty");
    let (task, _wt, head) = reviewed_task(&r);
    let main_before = git(&r.repo, &["rev-parse", "main"]);
    std::fs::write(r.repo.join("README.md"), "edited\n").unwrap();

    let err = land_task(&r.tasks, S1, "T-1").await.unwrap_err();

    assert_eq!(err.code(), "main_dirty");
    assert!(err.to_string().contains("README.md"), "{err}");
    assert_eq!(git(&r.repo, &["rev-parse", "main"]), main_before);
    assert_eq!(r.tasks.resolve(&task.id).unwrap().land_state, None);

    git(&r.repo, &["checkout", "--", "README.md"]);
    std::fs::write(r.repo.join("notes.txt"), "scratch\n").unwrap();
    let landed = land_task(&r.tasks, S1, "T-1").await.unwrap();
    assert_eq!(landed.commit, head);
}

#[tokio::test(flavor = "multi_thread")]
async fn land_refuses_a_branch_that_lacks_the_current_base_until_it_merges_again() {
    let r = setup("task-land-moved");
    let (_task, wt, _head) = reviewed_task(&r);
    let moved = commit(&r.repo, "other.txt", "other\n");

    let err = land_task(&r.tasks, S1, "T-1").await.unwrap_err();
    assert_eq!(err.code(), "base_moved");
    assert!(err.to_string().contains("merge main"), "{err}");
    assert_eq!(git(&r.repo, &["rev-parse", "main"]), moved);

    git(
        &wt,
        &[
            "-c",
            "commit.gpgsign=false",
            "merge",
            "-q",
            "--no-edit",
            "main",
        ],
    );
    let merged = git(&wt, &["rev-parse", "HEAD"]);
    let landed = land_task(&r.tasks, S1, "T-1").await.unwrap();
    assert_eq!(landed.commit, merged);
    assert_eq!(git(&r.repo, &["rev-parse", "main"]), merged);
}

#[tokio::test(flavor = "multi_thread")]
async fn land_refuses_a_base_checked_out_in_another_worktree() {
    let r = setup("task-land-elsewhere");
    let (_task, _wt, _head) = reviewed_task(&r);
    git(&r.repo, &["switch", "-q", "-c", "side"]);
    let holder = r.repo.with_file_name("wt-holder");
    git(
        &r.repo,
        &["worktree", "add", "-q", holder.to_str().unwrap(), "main"],
    );
    let main_before = git(&r.repo, &["rev-parse", "main"]);

    let err = land_task(&r.tasks, S1, "T-1").await.unwrap_err();

    assert_eq!(err.code(), "conflict");
    assert!(
        err.to_string().contains("checked out in another worktree"),
        "{err}"
    );
    assert_eq!(git(&r.repo, &["rev-parse", "main"]), main_before);
}

#[tokio::test(flavor = "multi_thread")]
async fn land_moves_a_base_checked_out_nowhere_by_ref() {
    let r = setup("task-land-ref");
    let (task, wt, head) = reviewed_task(&r);
    git(&r.repo, &["switch", "-q", "-c", "side"]);

    let landed = land_task(&r.tasks, S1, "T-1").await.unwrap();

    assert_eq!(landed.commit, head);
    assert_eq!(git(&r.repo, &["rev-parse", "main"]), head);
    assert_eq!(git(&r.repo, &["branch", "--show-current"]), "side");
    assert!(
        !r.repo.join("login.txt").exists(),
        "the main checkout stays on side"
    );

    // `branch -d` would refuse (side does not contain it); the base does.
    let recorded = r.tasks.task_worktree(&task.id).unwrap().unwrap();
    git(&r.repo, &["worktree", "remove", &wt.to_string_lossy()]);
    assert_eq!(
        super::finish::leftovers(&r.repo.to_string_lossy(), &recorded),
        None
    );
    assert!(!git(&r.repo, &["branch", "--list", "t-1-add-login"]).contains("t-1"));
}

#[test]
fn a_branch_with_commits_beyond_its_base_is_never_dropped() {
    let home = TestAppHome::new("task-land-keep-branch");
    let repo = scratch_repo(&home);
    git(&repo, &["switch", "-q", "-c", "work"]);
    commit(&repo, "work.txt", "work\n");
    git(&repo, &["switch", "-q", "main"]);
    let path = repo.to_string_lossy();

    assert!(!super::land::drop_landed_branch(&path, "work", "main"));
    assert!(git(&repo, &["branch", "--list", "work"]).contains("work"));
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_lands_in_one_project_are_serialized() {
    let r = setup("task-land-race");
    let one = add(&r.tasks, "One");
    let two = add(&r.tasks, "Two");
    let wt1 = start_in_worktree(&r.tasks, &r.repo, &one, S1, "t-1-one");
    let wt2 = start_in_worktree(&r.tasks, &r.repo, &two, S2, "t-2-two");
    let head1 = commit(&wt1, "one.txt", "one\n");
    let head2 = commit(&wt2, "two.txt", "two\n");
    set_status(&r.tasks, S1, "T-1", TaskStatus::InReview);
    set_status(&r.tasks, S2, "T-2", TaskStatus::InReview);

    let (a, b) = tokio::join!(
        land_task(&r.tasks, S1, "T-1"),
        land_task(&r.tasks, S2, "T-2")
    );

    let main = git(&r.repo, &["rev-parse", "main"]);
    // The loser either queued behind the running land or (it came after)
    // found the base moved.
    let lost_code = |e: &TaskError| matches!(e.code(), "base_moved" | "land_queued");
    match (a, b) {
        (Ok(won), Err(lost)) => {
            assert!(lost_code(&lost), "{lost:?}");
            assert_eq!(
                (won.commit.as_str(), main.as_str()),
                (head1.as_str(), head1.as_str())
            );
        }
        (Err(lost), Ok(won)) => {
            assert!(lost_code(&lost), "{lost:?}");
            assert_eq!(
                (won.commit.as_str(), main.as_str()),
                (head2.as_str(), head2.as_str())
            );
        }
        (a, b) => panic!("exactly one land wins: {a:?} / {b:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_claimant_lands_an_in_review_task_with_a_worktree() {
    let r = setup("task-land-checks");
    let task = add(&r.tasks, "Add login");
    let wt = start_in_worktree(&r.tasks, &r.repo, &task, S1, "t-1-add-login");
    commit(&wt, "login.txt", "login\n");

    let err = land_task(&r.tasks, S1, "T-1").await.unwrap_err();
    assert_eq!(err.code(), "invalid_input", "not in review yet: {err}");

    set_status(&r.tasks, S1, "T-1", TaskStatus::InReview);
    let err = land_task(&r.tasks, S2, "T-1").await.unwrap_err();
    assert_eq!(err.code(), "already_claimed");

    let plain = add(&r.tasks, "No worktree");
    r.tasks.agent_claim(S2, &plain.key).unwrap();
    set_status(&r.tasks, S2, &plain.key, TaskStatus::InReview);
    let err = land_task(&r.tasks, S2, &plain.key).await.unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    assert!(err.to_string().contains("no task worktree"), "{err}");
}

#[tokio::test(flavor = "multi_thread")]
async fn finishing_flow_lands_before_it_preclaims_then_done_passes_the_gate() {
    let r = setup("task-land-flow");
    let (blocker, _wt, _head) = reviewed_task(&r);
    let dependent = add(&r.tasks, "Use login");
    r.tasks
        .add_blocker(&Actor::User, &dependent.id, dependent.version, &blocker.id)
        .unwrap();

    let err = r.tasks.agent_claim(S1, "T-2").unwrap_err();
    assert_eq!(
        err.code(),
        "not_ready",
        "an unlanded blocker holds the dependent back"
    );

    land_task(&r.tasks, S1, "T-1").await.unwrap();
    let landed = r.tasks.resolve(&blocker.id).unwrap();
    r.tasks
        .agent_handoff(
            S1,
            "T-1",
            super::agent::AgentHandoff {
                version: landed.version,
                interfaces: "login()".into(),
                decisions: "JWT".into(),
                follow_ups: String::new(),
                summary: String::new(),
                ..Default::default()
            },
        )
        .unwrap();
    r.tasks
        .claim_with(
            ClaimRequest {
                claimant: S2,
                actor: &session(S1),
                preclaim_by: Some(S1),
                worktree: None,
            },
            &dependent.id,
        )
        .unwrap();
    finish_done(&r.tasks, S1, "T-1", &["T-2"]);

    let done = r.tasks.resolve(&blocker.id).unwrap();
    assert_eq!(done.status, TaskStatus::Done);
    assert_eq!(done.land_state, Some(LandState::Landed));
}

#[tokio::test(flavor = "multi_thread")]
async fn handoff_note_fills_touched_files_from_land_diff_and_gates_done() {
    let r = setup("task-land-handoff");
    let (task, _wt, head) = reviewed_task(&r);

    let landed = land_task(&r.tasks, S1, "T-1").await.unwrap();
    assert_eq!(landed.commit, head);
    assert_eq!(landed.touched_files, vec!["login.txt".to_string()]);

    // Done is refused while no handoff note exists on a landed worktree task.
    let before_done = r.tasks.resolve(&task.id).unwrap();
    let err = r
        .tasks
        .agent_update(
            S1,
            "T-1",
            AgentUpdate {
                version: before_done.version,
                patch: AgentPatch {
                    status: Some(TaskStatus::Done),
                    ..Default::default()
                },
                review: Some("passed".into()),
                started: Some(Vec::new()),
            },
        )
        .unwrap_err();
    assert_eq!(err.code(), "not_ready");
    assert!(err.to_string().contains("task_handoff"), "{err}");

    // Blank handoff is refused.
    let err = r
        .tasks
        .agent_handoff(
            S1,
            "T-1",
            super::agent::AgentHandoff {
                version: before_done.version,
                interfaces: "   ".into(),
                decisions: String::new(),
                follow_ups: String::new(),
                summary: String::new(),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");

    // Non-claimant cannot write the handoff.
    let err = r
        .tasks
        .agent_handoff(
            S2,
            "T-1",
            super::agent::AgentHandoff {
                version: before_done.version,
                interfaces: "nope".into(),
                decisions: String::new(),
                follow_ups: String::new(),
                summary: String::new(),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(err.code(), "already_claimed");

    let ledger_before = r.tasks.ledger_head().unwrap();
    let written = r
        .tasks
        .agent_handoff(
            S1,
            "T-1",
            super::agent::AgentHandoff {
                version: before_done.version,
                interfaces: "POST /login".into(),
                decisions: "Use short-lived token".into(),
                follow_ups: "Add refresh endpoint".into(),
                summary: String::new(),
                ..Default::default()
            },
        )
        .unwrap();
    let note = written.value.handoff_note.expect("handoff note returned");
    assert_eq!(note.commit.as_deref(), Some(head.as_str()));
    assert_eq!(note.touched_files, vec!["login.txt".to_string()]);
    assert_eq!(note.interfaces, "POST /login");
    assert_eq!(note.decisions, "Use short-lived token");
    assert_eq!(note.follow_ups, "Add refresh endpoint");

    // Readable via task_get and recorded in the change record.
    let detail = r.tasks.agent_get(S1, "T-1").unwrap();
    assert_eq!(detail.row.handoff_note.as_ref(), Some(&note));
    let entries = r.tasks.ledger_after(ledger_before, 10).unwrap();
    assert_eq!(entries.len(), 1);
    assert!(entries[0].payload.to_string().contains("\"handoff\""));

    // Now Done passes the gate.
    finish_done(&r.tasks, S1, "T-1", &[]);
    assert_eq!(r.tasks.resolve(&task.id).unwrap().status, TaskStatus::Done);
}
