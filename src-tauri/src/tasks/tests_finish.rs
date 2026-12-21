//! The cleanup after a task with a task worktree is finished: archive after
//! land, keep without land, the cancel rules, failures and the wait for the
//! session's turn. Session steps are faked; branches are real git. The last
//! test runs the real worktree, session row and collection on a temp repo.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::finish::*;
use super::land::land_task;
use super::session_start::{
    start_task_session, NewSession, SendOutcome, StartRequest, StartSteps, TASK_SESSION_SOURCE,
};
use super::tests_land::{
    add, commit, finish_done, git, scratch_repo, set_status, start_in_worktree, S1, S2,
};
use super::types::*;
use super::{open_project, ProjectTasks};
use crate::commands::{BaseSnapshot, BaseWorktree};
use crate::session_api::SessionPrefs;
use crate::test_support::TestAppHome;

#[derive(Default)]
struct Fake {
    /// Polls that still report the turn as busy (`u32::MAX`: forever).
    busy: Mutex<u32>,
    sleeps: Mutex<Vec<Duration>>,
    archived: Mutex<Vec<String>>,
    /// `collect:<id>` / `archive:<id>` in call order.
    calls: Mutex<Vec<String>>,
    fail_collect: Option<String>,
    fail_archive: Option<String>,
    announced: Mutex<usize>,
    /// Runs on the first busy poll (the user reopening the task meanwhile).
    on_busy: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl FinishSteps for Fake {
    fn turn_busy(&self, _session_id: &str) -> bool {
        if let Some(hook) = self.on_busy.lock().unwrap().take() {
            hook();
        }
        let mut busy = self.busy.lock().unwrap();
        if *busy == 0 {
            return false;
        }
        if *busy != u32::MAX {
            *busy -= 1;
        }
        true
    }

    async fn sleep(&self, delay: Duration) {
        self.sleeps.lock().unwrap().push(delay);
    }

    async fn collect_worktree(&self, session_id: &str, _wt: &TaskWorktree) -> Result<(), String> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("collect:{session_id}"));
        match &self.fail_collect {
            Some(detail) => Err(detail.clone()),
            None => Ok(()),
        }
    }

    async fn archive_session(&self, session_id: &str) -> Result<(), String> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("archive:{session_id}"));
        match &self.fail_archive {
            Some(detail) => Err(detail.clone()),
            None => {
                self.archived.lock().unwrap().push(session_id.to_string());
                Ok(())
            }
        }
    }

    fn announce(&self, _change: &TasksChanged) {
        *self.announced.lock().unwrap() += 1;
    }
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

async fn finish(fake: &Arc<Fake>, r: &Repo, id: &str, actor: Actor) -> FinishOutcome {
    finish_task(fake.clone(), r.tasks.clone(), id.to_string(), actor).await
}

fn user_cancel(tasks: &ProjectTasks, id: &str) {
    let task = tasks.resolve(id).unwrap();
    tasks
        .update(
            &Actor::User,
            id,
            task.version,
            TaskPatch {
                status: Some(TaskStatus::Canceled),
                ..TaskPatch::default()
            },
        )
        .unwrap();
}

fn user_done(tasks: &ProjectTasks, id: &str) {
    let task = tasks.resolve(id).unwrap();
    tasks
        .update(
            &Actor::User,
            id,
            task.version,
            TaskPatch {
                status: Some(TaskStatus::Done),
                ..TaskPatch::default()
            },
        )
        .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn done_after_land_archives_once_the_turn_ends_and_releases_the_claim() {
    let r = setup("task-finish-landed");
    let task = add(&r.tasks, "Add login");
    let wt = start_in_worktree(&r.tasks, &r.repo, &task, S1, "t-1-add-login");
    commit(&wt, "login.txt", "login\n");
    set_status(&r.tasks, S1, "T-1", TaskStatus::InReview);
    land_task(&r.tasks, S1, "T-1").await.unwrap();
    finish_done(&r.tasks, S1, "T-1", &[]);
    let fake = Arc::new(Fake {
        busy: Mutex::new(2),
        ..Fake::default()
    });

    let outcome = finish(
        &fake,
        &r,
        &task.id,
        Actor::Session {
            session_id: S1.into(),
        },
    )
    .await;

    assert_eq!(outcome, FinishOutcome::Archived);
    assert_eq!(
        fake.sleeps.lock().unwrap().len(),
        2,
        "waited for the turn to end"
    );
    assert_eq!(*fake.archived.lock().unwrap(), [S1]);
    let after = r.tasks.resolve(&task.id).unwrap();
    assert_eq!(after.status, TaskStatus::Done);
    assert!(after.claim.is_none());
    assert_eq!(after.assignee, Assignee::None);
    assert!(after.worktree.is_none());
    assert_eq!(after.cleanup, None);
    let last = r.tasks.history(&task.id).unwrap().pop().unwrap();
    assert_eq!(last.action, HistoryAction::Archived);
    assert!(last.changes.iter().any(|c| c.field == "archive"));
}

#[tokio::test(flavor = "multi_thread")]
async fn done_without_land_keeps_session_worktree_and_claim() {
    let r = setup("task-finish-unlanded");
    let task = add(&r.tasks, "Add login");
    let wt = start_in_worktree(&r.tasks, &r.repo, &task, S1, "t-1-add-login");
    commit(&wt, "login.txt", "login\n");
    user_done(&r.tasks, &task.id);
    let fake = Arc::new(Fake::default());

    let outcome = finish(&fake, &r, &task.id, Actor::User).await;

    assert_eq!(outcome, FinishOutcome::NotLanded);
    assert!(fake.archived.lock().unwrap().is_empty());
    let after = r.tasks.resolve(&task.id).unwrap();
    assert_eq!(after.claim.unwrap().session_id, S1);
    assert_eq!(after.worktree.unwrap().branch, "t-1-add-login");
    assert_eq!(after.land_state, None);
    assert!(wt.is_dir());
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_without_unique_commits_archives_and_releases() {
    let r = setup("task-finish-cancel-empty");
    let task = add(&r.tasks, "Never started");
    start_in_worktree(&r.tasks, &r.repo, &task, S1, "t-1-never-started");
    user_cancel(&r.tasks, &task.id);
    let fake = Arc::new(Fake::default());

    let outcome = finish(&fake, &r, &task.id, Actor::User).await;

    assert_eq!(outcome, FinishOutcome::Archived);
    assert_eq!(*fake.archived.lock().unwrap(), [S1]);
    let after = r.tasks.resolve(&task.id).unwrap();
    assert!(after.claim.is_none());
    assert!(after.worktree.is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_with_unlanded_commits_keeps_everything_and_flags_it() {
    let r = setup("task-finish-cancel-kept");
    let task = add(&r.tasks, "Half done");
    let wt = start_in_worktree(&r.tasks, &r.repo, &task, S1, "t-1-half-done");
    commit(&wt, "half.txt", "half\n");
    user_cancel(&r.tasks, &task.id);
    let fake = Arc::new(Fake::default());

    let outcome = finish(&fake, &r, &task.id, Actor::User).await;

    assert_eq!(outcome, FinishOutcome::KeptWorktree);
    assert!(fake.archived.lock().unwrap().is_empty());
    let after = r.tasks.resolve(&task.id).unwrap();
    assert_eq!(after.cleanup, Some(CleanupState::KeptWorktree));
    assert_eq!(
        after.claim.unwrap().session_id,
        S1,
        "the session stays reachable"
    );
    assert!(after.worktree.is_some());
    assert!(wt.is_dir());
    assert_eq!(*fake.announced.lock().unwrap(), 1);

    let reopened = r.tasks.resolve(&task.id).unwrap();
    let reopened = r
        .tasks
        .update(
            &Actor::User,
            &task.id,
            reopened.version,
            TaskPatch {
                status: Some(TaskStatus::Todo),
                ..TaskPatch::default()
            },
        )
        .unwrap();
    assert_eq!(reopened.cleanup, None, "reopening clears the flag");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_worktree_is_collected_before_the_session_is_archived() {
    let r = setup("task-finish-order");
    let task = add(&r.tasks, "Never started");
    start_in_worktree(&r.tasks, &r.repo, &task, S1, "t-1-never-started");
    user_cancel(&r.tasks, &task.id);
    let fake = Arc::new(Fake::default());

    assert_eq!(
        finish(&fake, &r, &task.id, Actor::User).await,
        FinishOutcome::Archived
    );
    assert_eq!(
        *fake.calls.lock().unwrap(),
        [format!("collect:{S1}"), format!("archive:{S1}")]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_archive_that_fails_after_collection_is_flagged_and_retried() {
    let r = setup("task-finish-archive-failed");
    let task = add(&r.tasks, "Never started");
    start_in_worktree(&r.tasks, &r.repo, &task, S1, "t-1-never-started");
    user_cancel(&r.tasks, &task.id);
    let fake = Arc::new(Fake {
        fail_archive: Some("session index locked".into()),
        ..Fake::default()
    });

    let outcome = finish(&fake, &r, &task.id, Actor::User).await;

    assert!(
        matches!(&outcome, FinishOutcome::CleanupFailed(d) if d.contains("not archived: session index locked")),
        "{outcome:?}"
    );
    let after = r.tasks.resolve(&task.id).unwrap();
    assert_eq!(after.cleanup, Some(CleanupState::Failed));
    assert!(after.worktree.is_some(), "due again at the next start");
    assert_eq!(
        resume_due(&r.tasks).unwrap(),
        std::slice::from_ref(&task.id)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_collection_keeps_the_session_unarchived_and_flags_cleanup_failed() {
    let r = setup("task-finish-failed");
    let task = add(&r.tasks, "Never started");
    start_in_worktree(&r.tasks, &r.repo, &task, S1, "t-1-never-started");
    user_cancel(&r.tasks, &task.id);
    let fake = Arc::new(Fake {
        fail_collect: Some("worktree kept at /x: dirty".into()),
        ..Fake::default()
    });

    let outcome = finish(&fake, &r, &task.id, Actor::User).await;

    assert_eq!(
        outcome,
        FinishOutcome::CleanupFailed("worktree kept at /x: dirty".into())
    );
    assert_eq!(
        *fake.calls.lock().unwrap(),
        [format!("collect:{S1}")],
        "the session is not archived while its worktree stays"
    );
    assert!(fake.archived.lock().unwrap().is_empty());
    let after = r.tasks.resolve(&task.id).unwrap();
    assert_eq!(after.status, TaskStatus::Canceled);
    assert_eq!(after.cleanup, Some(CleanupState::Failed));
    let last = r.tasks.history(&task.id).unwrap().pop().unwrap();
    let detail = last
        .changes
        .iter()
        .find(|c| c.field == "cleanupDetail")
        .unwrap();
    assert_eq!(detail.to, "worktree kept at /x: dirty");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_that_never_ends_gives_up_and_flags_cleanup_failed() {
    let r = setup("task-finish-busy");
    let task = add(&r.tasks, "Never started");
    start_in_worktree(&r.tasks, &r.repo, &task, S1, "t-1-never-started");
    user_cancel(&r.tasks, &task.id);
    let fake = Arc::new(Fake {
        busy: Mutex::new(u32::MAX),
        ..Fake::default()
    });

    let outcome = finish(&fake, &r, &task.id, Actor::User).await;

    assert!(
        matches!(outcome, FinishOutcome::CleanupFailed(_)),
        "{outcome:?}"
    );
    assert!(fake.archived.lock().unwrap().is_empty());
    let sleeps = fake.sleeps.lock().unwrap();
    assert_eq!(sleeps.len() as u32, MAX_BUSY_POLLS);
    assert_eq!(sleeps[0], Duration::from_millis(500));
    assert_eq!(*sleeps.last().unwrap(), Duration::from_secs(15));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_task_reopened_while_the_turn_runs_is_left_alone() {
    let r = setup("task-finish-reopened");
    let task = add(&r.tasks, "Never started");
    start_in_worktree(&r.tasks, &r.repo, &task, S1, "t-1-never-started");
    user_cancel(&r.tasks, &task.id);
    let (tasks, id) = (r.tasks.clone(), task.id.clone());
    let fake = Arc::new(Fake {
        busy: Mutex::new(1),
        on_busy: Mutex::new(Some(Box::new(move || {
            let current = tasks.resolve(&id).unwrap();
            tasks
                .update(
                    &Actor::User,
                    &id,
                    current.version,
                    TaskPatch {
                        status: Some(TaskStatus::Todo),
                        ..TaskPatch::default()
                    },
                )
                .unwrap();
        }))),
        ..Fake::default()
    });

    let outcome = finish(&fake, &r, &task.id, Actor::User).await;

    assert_eq!(outcome, FinishOutcome::Untouched);
    assert!(fake.archived.lock().unwrap().is_empty());
    assert_eq!(
        r.tasks.resolve(&task.id).unwrap().claim.unwrap().session_id,
        S1
    );
}

/// An existing session in its own linked worktree, handed the task through
/// Assign to session…: recorded for land, not created by the task.
fn assign_in_worktree(r: &Repo, task: &Task, session_id: &str, branch: &str) -> PathBuf {
    let path = r.repo.with_file_name(format!("wt-{branch}"));
    git(
        &r.repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            branch,
            path.to_str().unwrap(),
        ],
    );
    r.tasks
        .claim_with(
            super::store::ClaimRequest {
                claimant: session_id,
                actor: &Actor::User,
                preclaim_by: None,
                worktree: Some(&super::store::NewTaskWorktree {
                    worktree_path: path.to_string_lossy().to_string(),
                    branch: branch.into(),
                    base_branch: "main".into(),
                    owned: false,
                    start: None,
                }),
            },
            &task.id,
        )
        .unwrap();
    path
}

#[tokio::test(flavor = "multi_thread")]
async fn an_assigned_sessions_own_worktree_is_never_archived_or_collected() {
    let r = setup("task-finish-assigned");
    let landed = add(&r.tasks, "Landed");
    let wt = assign_in_worktree(&r, &landed, S1, "feature-landed");
    commit(&wt, "a.txt", "a\n");
    set_status(&r.tasks, S1, "T-1", TaskStatus::InReview);
    land_task(&r.tasks, S1, "T-1").await.unwrap();
    finish_done(&r.tasks, S1, "T-1", &[]);
    let canceled = add(&r.tasks, "Canceled");
    let wt2 = assign_in_worktree(&r, &canceled, S2, "feature-empty");
    user_cancel(&r.tasks, &canceled.id);
    assert!(
        resume_due(&r.tasks).unwrap().is_empty(),
        "startup skips them"
    );
    let fake = Arc::new(Fake::default());

    for task in [&landed, &canceled] {
        let outcome = finish(&fake, &r, &task.id, Actor::User).await;
        assert_eq!(outcome, FinishOutcome::Untouched);
    }

    assert!(fake.archived.lock().unwrap().is_empty());
    assert!(wt.is_dir() && wt2.is_dir());
    let after = r.tasks.resolve(&landed.id).unwrap();
    assert_eq!(after.claim.unwrap().session_id, S1);
    assert_eq!(after.cleanup, None);
    assert!(resume_cleanup(fake.clone(), r.tasks.clone())
        .await
        .is_empty());
}

// ── Resume at startup: finished tasks whose cleanup never ran ─────────────

fn plain_start(r: &Repo, title: &str, session_id: &str, branch: &str) -> (Task, PathBuf) {
    let task = add(&r.tasks, title);
    let wt = start_in_worktree(&r.tasks, &r.repo, &task, session_id, branch);
    (task, wt)
}

#[tokio::test(flavor = "multi_thread")]
async fn resume_selects_landed_done_and_canceled_tasks_that_still_hold_a_worktree() {
    let r = setup("task-resume-select");
    let (landed, wt) = plain_start(&r, "Landed", S1, "t-1-landed");
    commit(&wt, "a.txt", "a\n");
    set_status(&r.tasks, S1, "T-1", TaskStatus::InReview);
    land_task(&r.tasks, S1, "T-1").await.unwrap();
    finish_done(&r.tasks, S1, "T-1", &[]);
    let (unlanded, wt) = plain_start(&r, "Unlanded", "s-2", "t-2-unlanded");
    commit(&wt, "b.txt", "b\n");
    user_done(&r.tasks, &unlanded.id);
    let (empty_cancel, _) = plain_start(&r, "Empty cancel", "s-3", "t-3-empty");
    user_cancel(&r.tasks, &empty_cancel.id);
    let (kept_cancel, wt) = plain_start(&r, "Kept cancel", "s-4", "t-4-kept");
    commit(&wt, "d.txt", "d\n");
    user_cancel(&r.tasks, &kept_cancel.id);
    let (flagged, wt) = plain_start(&r, "Already kept", "s-5", "t-5-flagged");
    commit(&wt, "e.txt", "e\n");
    user_cancel(&r.tasks, &flagged.id);
    let fake = Arc::new(Fake::default());
    assert_eq!(
        finish(&fake, &r, &flagged.id, Actor::User).await,
        FinishOutcome::KeptWorktree
    );
    plain_start(&r, "Still open", "s-6", "t-6-open");
    let no_worktree = add(&r.tasks, "No worktree");
    r.tasks.agent_claim("s-7", &no_worktree.key).unwrap();
    user_done(&r.tasks, &no_worktree.id);

    let due = resume_due(&r.tasks).unwrap();

    assert_eq!(
        due,
        [landed.id, empty_cancel.id, kept_cancel.id],
        "landed done, canceled, and canceled-with-commits not yet flagged"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn resume_runs_the_finish_cleanup_once_and_a_second_run_changes_nothing() {
    let r = setup("task-resume-run");
    let (landed, wt) = plain_start(&r, "Landed", S1, "t-1-landed");
    commit(&wt, "a.txt", "a\n");
    set_status(&r.tasks, S1, "T-1", TaskStatus::InReview);
    land_task(&r.tasks, S1, "T-1").await.unwrap();
    finish_done(&r.tasks, S1, "T-1", &[]);
    let (kept, wt) = plain_start(&r, "Kept cancel", S2, "t-2-kept");
    commit(&wt, "b.txt", "b\n");
    user_cancel(&r.tasks, &kept.id);
    let fake = Arc::new(Fake::default());

    let first = resume_cleanup(fake.clone(), r.tasks.clone()).await;

    assert_eq!(
        first,
        [
            (landed.id.clone(), FinishOutcome::Archived),
            (kept.id.clone(), FinishOutcome::KeptWorktree),
        ]
    );
    assert_eq!(*fake.archived.lock().unwrap(), [S1]);
    let after = r.tasks.resolve(&landed.id).unwrap();
    assert!(after.worktree.is_none() && after.claim.is_none());
    let kept_after = r.tasks.resolve(&kept.id).unwrap();
    assert_eq!(kept_after.cleanup, Some(CleanupState::KeptWorktree));
    assert!(wt.is_dir(), "unlanded work is kept");

    let versions = |tasks: &ProjectTasks| -> Vec<i64> {
        tasks
            .list()
            .unwrap()
            .tasks
            .iter()
            .map(|t| t.version)
            .collect()
    };
    let before = versions(&r.tasks);
    let second = resume_cleanup(fake.clone(), r.tasks.clone()).await;
    assert!(second.is_empty(), "{second:?}");
    assert_eq!(versions(&r.tasks), before, "nothing written again");
    assert_eq!(*fake.archived.lock().unwrap(), [S1], "archived once");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_resumed_cleanup_that_fails_is_flagged_and_retried_on_the_next_run() {
    let r = setup("task-resume-failed");
    let (task, _) = plain_start(&r, "Empty cancel", S1, "t-1-empty");
    user_cancel(&r.tasks, &task.id);
    let failing = Arc::new(Fake {
        fail_collect: Some("worktree kept at /x: locked".into()),
        ..Fake::default()
    });

    let first = resume_cleanup(failing.clone(), r.tasks.clone()).await;

    assert_eq!(
        first,
        [(
            task.id.clone(),
            FinishOutcome::CleanupFailed("worktree kept at /x: locked".into())
        )]
    );
    let flagged = r.tasks.resolve(&task.id).unwrap();
    assert_eq!(flagged.cleanup, Some(CleanupState::Failed));
    assert_eq!(
        resume_due(&r.tasks).unwrap(),
        std::slice::from_ref(&task.id)
    );

    let fixed = Arc::new(Fake::default());
    let second = resume_cleanup(fixed.clone(), r.tasks.clone()).await;
    assert_eq!(second, [(task.id.clone(), FinishOutcome::Archived)]);
    let done = r.tasks.resolve(&task.id).unwrap();
    assert_eq!(done.cleanup, None);
    assert!(done.worktree.is_none());
    assert!(resume_due(&r.tasks).unwrap().is_empty());
}

// ── Real steps: task session start, land, done, archive and collect ──────

/// The App's worktree and session-row steps; the turn is faked.
struct LocalStart {
    project: crate::store::Project,
}

impl StartSteps for LocalStart {
    fn base_snapshot(&self, project_path: &str) -> Option<BaseSnapshot> {
        crate::commands::main_checkout_snapshot(project_path)
    }

    fn create_worktree(
        &self,
        project_path: &str,
        seed: &str,
        base: &BaseSnapshot,
    ) -> Result<BaseWorktree, String> {
        crate::commands::create_worktree_at(project_path, seed, base)
    }

    fn remove_worktree(&self, path: &str) -> Result<(), String> {
        crate::commands::remove_created_worktree(path)
    }

    fn create_session(&self, _project_path: &str, spec: &NewSession<'_>) -> Result<String, String> {
        crate::session_api::create_bound_session(
            &self.project,
            spec.title,
            TASK_SESSION_SOURCE,
            &spec.worktree.path,
            &spec.worktree.branch,
            spec.prefs,
        )
    }

    async fn discard_session(&self, session_id: &str) -> Result<(), String> {
        crate::store::delete_session(session_id)
    }

    async fn send(&self, _session_id: &str, _prompt: String) -> SendOutcome {
        SendOutcome::Started
    }

    fn locale(&self) -> String {
        "en".into()
    }

    fn announce(&self, _change: &TasksChanged) {}
}

/// The archive's safe worktree collection, then the session row's archived
/// flag; no app handle, no agent to drop.
struct LocalArchive {
    project_path: String,
}

impl FinishSteps for LocalArchive {
    fn turn_busy(&self, _session_id: &str) -> bool {
        false
    }

    async fn sleep(&self, _delay: Duration) {}

    async fn collect_worktree(&self, _session_id: &str, wt: &TaskWorktree) -> Result<(), String> {
        crate::commands::remove_created_worktree(&wt.worktree_path)?;
        leftovers(&self.project_path, wt).map_or(Ok(()), Err)
    }

    async fn archive_session(&self, session_id: &str) -> Result<(), String> {
        crate::store::set_session_archived(session_id, true).map(|_| ())
    }

    fn announce(&self, _change: &TasksChanged) {}
}

#[tokio::test(flavor = "multi_thread")]
async fn real_done_after_land_removes_worktree_and_branch_and_archives_the_session() {
    let home = TestAppHome::new("task-finish-real");
    let mut settings = crate::store::load_settings();
    settings.session_data_mode = "independent".into();
    crate::store::save_settings(&settings).unwrap();
    let repo = scratch_repo(&home);
    let project = crate::store::add_project(repo.to_string_lossy().to_string(), true).unwrap();
    let tasks = open_project(&project.path)
        .unwrap()
        .with_liveness(Arc::new(|_: &str| true));
    add(&tasks, "Add login");
    let started = start_task_session(
        Arc::new(LocalStart {
            project: project.clone(),
        }),
        tasks.clone(),
        StartRequest {
            task_ref: "T-1".into(),
            actor: Actor::User,
            prefs: SessionPrefs::default(),
        },
    )
    .await
    .unwrap();
    let wt = Path::new(&started.worktree_path).to_path_buf();
    let sid = started.session_id.clone();
    commit(&wt, "login.txt", "login\n");
    set_status(&tasks, &sid, "T-1", TaskStatus::InReview);
    land_task(&tasks, &sid, "T-1").await.unwrap();
    finish_done(&tasks, &sid, "T-1", &[]);

    let outcome = finish_task(
        Arc::new(LocalArchive {
            project_path: tasks.project_path.clone(),
        }),
        tasks.clone(),
        started.task.id.clone(),
        Actor::Session {
            session_id: sid.clone(),
        },
    )
    .await;

    assert_eq!(outcome, FinishOutcome::Archived);
    assert!(!wt.exists(), "worktree collected");
    assert_eq!(
        git(&repo, &["branch", "--list", &started.branch]),
        "",
        "branch deleted"
    );
    assert_eq!(
        std::fs::read_to_string(repo.join("login.txt")).unwrap(),
        "login\n",
        "the landed work stays on main"
    );
    let row = crate::store::load_sessions_index()
        .into_iter()
        .find(|s| s.id == sid)
        .unwrap();
    assert!(row.archived);
    let task = tasks.resolve(&started.task.id).unwrap();
    assert!(task.claim.is_none());
    assert!(task.worktree.is_none());
    assert_eq!(task.land_state, Some(LandState::Landed));
}
