//! The host land queue (BOR-247) against temporary git repositories: a land
//! that would wait is queued at once, the line is first come first served,
//! queued sessions are told when the base moves or their turn comes, and a
//! dead session leaves the line.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::land::{land_lock, land_task};
use super::land_queue;
use super::notice_i18n::NoticeKey;
use super::tests_land::{add, commit, git, scratch_repo, set_status, start_in_worktree};
use super::types::*;
use super::{open_project, ProjectTasks};
use crate::test_support::TestAppHome;

const S3: &str = "session-three";

struct Line {
    _home: TestAppHome,
    repo: PathBuf,
    tasks: ProjectTasks,
    dead: Arc<Mutex<HashSet<String>>>,
    worktrees: Vec<PathBuf>,
}

/// T-1..T-3 in review, each in its own worktree with one commit.
fn setup(label: &str) -> Line {
    let home = TestAppHome::new(label);
    let repo = scratch_repo(&home);
    let dead: Arc<Mutex<HashSet<String>>> = Arc::default();
    let seen = dead.clone();
    let tasks = open_project(&repo.to_string_lossy())
        .unwrap()
        .with_liveness(Arc::new(move |s: &str| !seen.lock().unwrap().contains(s)));
    let mut worktrees = Vec::new();
    for (n, session) in [
        (1, super::tests_land::S1),
        (2, super::tests_land::S2),
        (3, S3),
    ] {
        let task = add(&tasks, &format!("Task {n}"));
        let wt = start_in_worktree(&tasks, &repo, &task, session, &format!("t-{n}"));
        commit(&wt, &format!("file-{n}.txt"), "work\n");
        set_status(&tasks, session, &task.key, TaskStatus::InReview);
        worktrees.push(wt);
    }
    Line {
        _home: home,
        repo,
        tasks,
        dead,
        worktrees,
    }
}

async fn wait_active(tasks: &ProjectTasks, key: &str) {
    for _ in 0..400 {
        let active = land_queue::queues()
            .get(&tasks.key)
            .and_then(|q| q.active_key().map(String::from));
        if active.as_deref() == Some(key) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{key} never became the active land");
}

fn queued(result: Result<super::land::Landed, TaskError>) -> (usize, String) {
    match result {
        Err(TaskError::LandQueued {
            position, behind, ..
        }) => (position, behind),
        other => panic!("expected land_queued, got {other:?}"),
    }
}

/// Notice lines owed to `session`, as (key, args).
fn owed(tasks: &ProjectTasks, session: &str) -> Vec<(NoticeKey, Vec<(String, String)>)> {
    let running = tasks
        .running_task_sessions()
        .unwrap()
        .into_iter()
        .find(|s| s.session_id == session)
        .expect("running task session");
    tasks
        .pending_notice(&running)
        .unwrap()
        .lines
        .into_iter()
        .map(|l| (l.key, l.args))
        .collect()
}

fn has(lines: &[(NoticeKey, Vec<(String, String)>)], key: NoticeKey, arg: (&str, &str)) -> bool {
    lines
        .iter()
        .any(|(k, args)| *k == key && args.iter().any(|(n, v)| n == arg.0 && v == arg.1))
}

fn ledger_kinds(tasks: &ProjectTasks, kind: &str) -> Vec<serde_json::Value> {
    tasks
        .ledger_after(0, 1000)
        .unwrap()
        .into_iter()
        .filter(|e| e.kind == kind)
        .map(|e| e.payload)
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn lands_queue_first_come_first_served_and_the_line_is_told_what_moved() {
    let l = setup("task-land-queue");
    let (s1, s2) = (super::tests_land::S1, super::tests_land::S2);
    let lock = land_lock(&l.tasks.key);
    let held = lock.lock().await;
    let t = l.tasks.clone();
    let first = tokio::spawn(async move { land_task(&t, s1, "T-1").await });
    wait_active(&l.tasks, "T-1").await;

    assert_eq!(
        queued(land_task(&l.tasks, s2, "T-2").await),
        (1, "T-1".into())
    );
    assert_eq!(
        queued(land_task(&l.tasks, S3, "T-3").await),
        (2, "T-2".into())
    );
    assert_eq!(ledger_kinds(&l.tasks, "land_queued").len(), 2);

    drop(held);
    let landed = first.await.unwrap().unwrap();
    let short = &landed.commit[..8];
    assert!(has(
        &owed(&l.tasks, s2),
        NoticeKey::LandQueueTurn,
        ("commit", short)
    ));
    let third = owed(&l.tasks, S3);
    assert!(has(&third, NoticeKey::LandQueueWait, ("position", "2")));
    assert!(has(&third, NoticeKey::LandQueueWait, ("landed", "T-1")));

    // T-3 may not pass T-2, and asking again does not requeue it.
    assert_eq!(
        queued(land_task(&l.tasks, S3, "T-3").await),
        (2, "T-2".into())
    );
    assert_eq!(ledger_kinds(&l.tasks, "land_queued").len(), 2);

    // T-2's land fails (it never merged the new base): the turn passes on.
    let err = land_task(&l.tasks, s2, "T-2").await.unwrap_err();
    assert_eq!(err.code(), "base_moved");
    assert!(has(
        &owed(&l.tasks, S3),
        NoticeKey::LandQueueNext,
        ("key", "T-3")
    ));

    let wt3 = &l.worktrees[2];
    git(
        wt3,
        &[
            "-c",
            "commit.gpgsign=false",
            "merge",
            "-q",
            "--no-edit",
            "main",
        ],
    );
    let landed = land_task(&l.tasks, S3, "T-3").await.unwrap();
    assert_eq!(git(&l.repo, &["rev-parse", "main"]), landed.commit);
    assert!(
        !land_queue::queues().contains_key(&l.tasks.key),
        "an empty queue is forgotten"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dead_session_leaves_the_line_and_the_next_one_is_told() {
    let l = setup("task-land-queue-dead");
    let (s1, s2) = (super::tests_land::S1, super::tests_land::S2);
    let lock = land_lock(&l.tasks.key);
    let held = lock.lock().await;
    let t = l.tasks.clone();
    let first = tokio::spawn(async move { land_task(&t, s1, "T-1").await });
    wait_active(&l.tasks, "T-1").await;
    queued(land_task(&l.tasks, s2, "T-2").await);

    l.dead.lock().unwrap().insert(s2.to_string());
    assert_eq!(
        queued(land_task(&l.tasks, S3, "T-3").await),
        (1, "T-1".into()),
        "the dead session's place is gone"
    );
    let dropped = ledger_kinds(&l.tasks, "land_dequeued");
    assert_eq!(dropped.len(), 1);
    assert_eq!(dropped[0]["task"], "T-2");
    assert_eq!(dropped[0]["reason"], "dead");

    drop(held);
    first.await.unwrap().unwrap();
    assert!(has(
        &owed(&l.tasks, S3),
        NoticeKey::LandQueueTurn,
        ("key", "T-3")
    ));

    // The head dies before its turn: the sweep empties the line.
    l.dead.lock().unwrap().insert(S3.to_string());
    l.tasks.sweep_land_queue().unwrap();
    assert_eq!(ledger_kinds(&l.tasks, "land_dequeued").len(), 2);
    assert!(!land_queue::queues().contains_key(&l.tasks.key));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_call_is_never_queued() {
    let l = setup("task-land-queue-refused");
    let s1 = super::tests_land::S1;
    let lock = land_lock(&l.tasks.key);
    let held = lock.lock().await;
    let t = l.tasks.clone();
    let first = tokio::spawn(async move { land_task(&t, s1, "T-1").await });
    wait_active(&l.tasks, "T-1").await;

    let err = land_task(&l.tasks, S3, "T-2").await.unwrap_err();
    assert_eq!(err.code(), "already_claimed");
    let err = land_task(&l.tasks, s1, "T-1").await.unwrap_err();
    assert_eq!(err.code(), "retry_later", "its own land is running");
    assert!(ledger_kinds(&l.tasks, "land_queued").is_empty());

    drop(held);
    first.await.unwrap().unwrap();
}
