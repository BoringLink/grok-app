//! Dry merges (BOR-249) against a temporary git repository: conflicting
//! running branches are told before either lands, a branch that conflicts
//! with its base is told, and passes are bounded and deduplicated.

use std::sync::Arc;
use std::time::Instant;

use super::dry_merge::{merge_conflicts, PASS_INTERVAL};
use super::notice_i18n::NoticeKey;
use super::open_project;
use super::tests_land::{add, commit, git, scratch_repo, start_in_worktree, S1, S2};
use super::ProjectTasks;
use crate::test_support::TestAppHome;

const S3: &str = "session-three";

fn owed(tasks: &ProjectTasks, session: &str) -> Vec<(NoticeKey, Vec<(String, String)>)> {
    let running = tasks
        .running_task_sessions()
        .unwrap()
        .into_iter()
        .find(|s| s.session_id == session)
        .unwrap();
    tasks
        .pending_notice(&running)
        .unwrap()
        .lines
        .into_iter()
        .map(|l| (l.key, l.args))
        .collect()
}

fn told(tasks: &ProjectTasks, session: &str, key: NoticeKey, arg: (&str, &str)) -> bool {
    owed(tasks, session)
        .iter()
        .any(|(k, args)| *k == key && args.iter().any(|(n, v)| n == arg.0 && v == arg.1))
}

fn conflicts_recorded(tasks: &ProjectTasks) -> usize {
    tasks
        .ledger_after(0, 1000)
        .unwrap()
        .iter()
        .filter(|e| e.kind == "dry_merge_conflict")
        .count()
}

#[test]
fn merge_tree_names_the_conflicting_files_and_nothing_for_clean_merges() {
    let home = TestAppHome::new("task-dry-merge-git");
    let repo = scratch_repo(&home);
    commit(&repo, "lines.txt", "1\n2\n3\n4\n5\n6\n7\n8\n");
    git(&repo, &["switch", "-q", "-c", "a"]);
    commit(&repo, "f.txt", "one\n");
    commit(&repo, "lines.txt", "first\n2\n3\n4\n5\n6\n7\n8\n");
    git(&repo, &["switch", "-q", "main"]);
    git(&repo, &["switch", "-q", "-c", "b"]);
    commit(&repo, "f.txt", "two\n");
    git(&repo, &["switch", "-q", "main"]);
    git(&repo, &["switch", "-q", "-c", "c"]);
    commit(&repo, "lines.txt", "1\n2\n3\n4\n5\n6\n7\nlast\n");
    let path = repo.to_string_lossy();
    let refs = git(&repo, &["for-each-ref"]);
    let head = git(&repo, &["rev-parse", "HEAD"]);
    let status = git(&repo, &["status", "--porcelain", "--ignored"]);

    assert_eq!(merge_conflicts(&path, "a", "b").unwrap(), ["f.txt"]);
    assert!(merge_conflicts(&path, "a", "main").unwrap().is_empty());
    assert!(
        merge_conflicts(&path, "a", "c").unwrap().is_empty(),
        "same file, different lines"
    );
    assert!(merge_conflicts(&path, "a", "nope").is_err());

    assert_eq!(git(&repo, &["for-each-ref"]), refs, "no ref written");
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), head);
    assert_eq!(
        git(&repo, &["status", "--porcelain", "--ignored"]),
        status,
        "worktree and index untouched"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn conflicting_branches_are_told_once_and_passes_are_bounded() {
    let home = TestAppHome::new("task-dry-merge");
    let repo = scratch_repo(&home);
    let tasks = open_project(&repo.to_string_lossy())
        .unwrap()
        .with_liveness(Arc::new(|_: &str| true));
    let mut worktrees = Vec::new();
    for (n, session) in [(1, S1), (2, S2), (3, S3)] {
        let task = add(&tasks, &format!("Task {n}"));
        worktrees.push(start_in_worktree(
            &tasks,
            &repo,
            &task,
            session,
            &format!("t-{n}"),
        ));
    }
    commit(&worktrees[0], "shared.txt", "one\n");
    commit(&worktrees[1], "shared.txt", "two\n");
    commit(&worktrees[2], "own.txt", "three\n");
    commit(&repo, "own.txt", "main\n");
    let t0 = Instant::now();

    let report = tasks.dry_merge_pass(t0).unwrap();

    assert_eq!(report.merges, 6, "three against the base, three pairs");
    assert_eq!(report.told.len(), 2);
    assert!(told(&tasks, S1, NoticeKey::DryMergePair, ("task", "T-2")));
    assert!(told(&tasks, S2, NoticeKey::DryMergePair, ("task", "T-1")));
    assert!(told(
        &tasks,
        S2,
        NoticeKey::DryMergePair,
        ("files", "shared.txt")
    ));
    assert!(told(
        &tasks,
        S3,
        NoticeKey::DryMergeBase,
        ("files", "own.txt")
    ));
    assert!(!told(&tasks, S3, NoticeKey::DryMergePair, ("task", "T-1")));
    assert_eq!(conflicts_recorded(&tasks), 2);

    assert_eq!(
        tasks.dry_merge_pass(t0).unwrap().merges,
        0,
        "at most one pass per interval"
    );
    assert_eq!(
        tasks.dry_merge_pass(t0 + PASS_INTERVAL).unwrap().merges,
        0,
        "nothing moved, nothing merged"
    );

    // T-2 moves on without resolving: its merges rerun and the conflict is told again.
    commit(&worktrees[1], "more.txt", "more\n");
    let report = tasks.dry_merge_pass(t0 + PASS_INTERVAL * 2).unwrap();
    assert_eq!(report.merges, 3, "T-2 against the base, T-1 and T-3");
    assert_eq!(report.told.len(), 1);
    assert_eq!(report.told[0].other.as_deref(), Some("T-2"));
    assert_eq!(conflicts_recorded(&tasks), 3);

    // A dead session's branch is left out.
    let tasks = tasks.with_liveness(Arc::new(|s: &str| s != S1));
    commit(&worktrees[0], "late.txt", "late\n");
    let report = tasks.dry_merge_pass(t0 + PASS_INTERVAL * 3).unwrap();
    assert_eq!(report.merges, 0);
}
