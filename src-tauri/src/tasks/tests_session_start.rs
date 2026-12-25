//! Task session start and assign: order, all-or-nothing rollback with a
//! failure injected at each step, error codes, pre-claim and the Done gate.
//! The last tests run the real worktree and session-row steps on a temp repo.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use super::agent::{AgentPatch, AgentUpdate};
use super::session_start::*;
use super::store::StartPoint;
use super::types::*;
use super::{open_project, ProjectTasks};
use crate::commands::{BaseSnapshot, BaseWorktree};
use crate::session_api::SessionPrefs;
use crate::test_support::TestAppHome;

const CALLER: &str = "session-caller";
const OTHER: &str = "session-other";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum FailAt {
    Nothing,
    NoGit,
    Worktree,
    Session,
    /// Another start claims the task while this one creates its session.
    ClaimRace,
    RemoveWorktree,
}

struct Fake {
    fail: FailAt,
    send: SendOutcome,
    tasks: Mutex<Option<ProjectTasks>>,
    log: Mutex<Vec<String>>,
    worktrees: Mutex<Vec<String>>,
    sessions: Mutex<Vec<String>>,
    prompts: Mutex<Vec<(String, String)>>,
    prefs: Mutex<Vec<SessionPrefs>>,
    announced: Mutex<usize>,
    /// The base commit the main checkout's branch points at now.
    head: Mutex<String>,
    /// Base commit each worktree was asked to be cut from.
    created_from: Mutex<Vec<String>>,
    /// Simulates a land between the start's read and its worktree create:
    /// the base moves and the land writes its change-record entry.
    land_before_create: Mutex<bool>,
}

impl Fake {
    fn new(fail: FailAt, send: SendOutcome) -> Arc<Self> {
        Arc::new(Self {
            fail,
            send,
            tasks: Mutex::new(None),
            log: Mutex::new(Vec::new()),
            worktrees: Mutex::new(Vec::new()),
            sessions: Mutex::new(Vec::new()),
            prompts: Mutex::new(Vec::new()),
            prefs: Mutex::new(Vec::new()),
            announced: Mutex::new(0),
            head: Mutex::new("c1".into()),
            created_from: Mutex::new(Vec::new()),
            land_before_create: Mutex::new(false),
        })
    }

    fn log(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }

    fn push(&self, entry: impl Into<String>) {
        self.log.lock().unwrap().push(entry.into());
    }

    fn live_sessions(&self) -> Vec<String> {
        self.sessions.lock().unwrap().clone()
    }

    fn live_worktrees(&self) -> Vec<String> {
        self.worktrees.lock().unwrap().clone()
    }
}

impl StartSteps for Fake {
    fn base_snapshot(&self, _project_path: &str) -> Option<BaseSnapshot> {
        self.push("base");
        (self.fail != FailAt::NoGit).then(|| BaseSnapshot {
            branch: "main".to_string(),
            commit: self.head.lock().unwrap().clone(),
        })
    }

    fn create_worktree(
        &self,
        project_path: &str,
        seed: &str,
        base: &BaseSnapshot,
    ) -> Result<BaseWorktree, String> {
        self.push(format!("worktree {seed}"));
        self.created_from.lock().unwrap().push(base.commit.clone());
        if *self.land_before_create.lock().unwrap() {
            *self.head.lock().unwrap() = "c2".into();
            let tasks = self.tasks.lock().unwrap().clone().unwrap();
            add(&tasks, "Landed meanwhile");
        }
        if self.fail == FailAt::Worktree {
            return Err("disk full".into());
        }
        let path = format!("{project_path}-{seed}");
        self.worktrees.lock().unwrap().push(path.clone());
        Ok(BaseWorktree {
            path,
            name: seed.into(),
            branch: seed.into(),
            mode: "independent".into(),
            base: "main".into(),
        })
    }

    fn remove_worktree(&self, path: &str) -> Result<(), String> {
        self.push("remove worktree");
        if self.fail == FailAt::RemoveWorktree {
            return Err(format!("worktree left at {path}: dirty"));
        }
        self.worktrees.lock().unwrap().retain(|p| p != path);
        Ok(())
    }

    fn create_session(&self, _project_path: &str, spec: &NewSession<'_>) -> Result<String, String> {
        self.push(format!("session {}", spec.title));
        if self.fail == FailAt::Session {
            return Err("index locked".into());
        }
        if self.fail == FailAt::ClaimRace {
            let tasks = self.tasks.lock().unwrap().clone().unwrap();
            let id = tasks.resolve("T-1").unwrap().id;
            tasks
                .claim_with(
                    super::store::ClaimRequest {
                        claimant: OTHER,
                        actor: &Actor::User,
                        preclaim_by: None,
                        worktree: None,
                    },
                    &id,
                )
                .unwrap();
        }
        self.prefs.lock().unwrap().push(spec.prefs.clone());
        let id = format!("new-{}", self.sessions.lock().unwrap().len() + 1);
        self.sessions.lock().unwrap().push(id.clone());
        Ok(id)
    }

    async fn discard_session(&self, session_id: &str) -> Result<(), String> {
        self.push("discard session");
        self.sessions.lock().unwrap().retain(|s| s != session_id);
        Ok(())
    }

    async fn send(&self, session_id: &str, prompt: String) -> SendOutcome {
        self.push("send");
        self.prompts
            .lock()
            .unwrap()
            .push((session_id.to_string(), prompt));
        self.send.clone()
    }

    fn locale(&self) -> String {
        "en".into()
    }

    fn announce(&self, _change: &TasksChanged) {
        *self.announced.lock().unwrap() += 1;
    }
}

struct Setup {
    _home: TestAppHome,
    tasks: ProjectTasks,
}

fn setup(label: &str) -> Setup {
    let home = TestAppHome::new(label);
    let project = home.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let tasks = open_project(&project.to_string_lossy())
        .unwrap()
        .with_liveness(Arc::new(|s: &str| s != "session-dead"));
    Setup { _home: home, tasks }
}

fn add(tasks: &ProjectTasks, title: &str) -> Task {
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

fn user_start(task_ref: &str) -> StartRequest {
    StartRequest {
        task_ref: task_ref.into(),
        actor: Actor::User,
        prefs: SessionPrefs::default(),
    }
}

async fn start(
    fake: &Arc<Fake>,
    tasks: &ProjectTasks,
    req: StartRequest,
) -> Result<StartedTaskSession, TaskError> {
    *fake.tasks.lock().unwrap() = Some(tasks.clone());
    start_task_session(fake.clone(), tasks.clone(), req).await
}

/// Nothing of a failed start is left: no worktree, no session, no claim.
fn assert_nothing_left(fake: &Fake, tasks: &ProjectTasks, id: &str) {
    assert!(
        fake.live_worktrees().is_empty(),
        "worktree left: {:?}",
        fake.log()
    );
    assert!(
        fake.live_sessions().is_empty(),
        "session left: {:?}",
        fake.log()
    );
    let task = tasks.resolve(id).unwrap();
    assert!(task.claim.is_none(), "claim left: {:?}", task.claim);
    assert_eq!(task.assignee, Assignee::None);
    assert!(tasks.task_worktree(id).unwrap().is_none());
}

#[tokio::test]
async fn start_creates_worktree_session_claim_and_sends_the_opening_prompt() {
    let s = setup("task-start-ok");
    let task = add(&s.tasks, "Add login");
    let fake = Fake::new(FailAt::Nothing, SendOutcome::Started);

    let started = start(&fake, &s.tasks, user_start("T-1")).await.unwrap();

    assert_eq!(
        fake.log(),
        [
            "base",
            "worktree feat/t-1-add-login",
            "session T-1 Add login",
            "send"
        ]
    );
    assert_eq!(started.session_id, "new-1");
    assert_eq!(started.branch, "feat/t-1-add-login");
    assert_eq!(started.base_branch, "main");
    assert!(!started.queued);
    let claim = started.task.claim.clone().unwrap();
    assert_eq!(claim.session_id, "new-1");
    let recorded = s.tasks.task_worktree(&task.id).unwrap().unwrap();
    assert_eq!(recorded.worktree_path, started.worktree_path);
    assert_eq!(recorded.base_branch, "main");
    assert!(
        recorded.owned,
        "finish cleanup may collect what the start created"
    );
    let history = s.tasks.history(&task.id).unwrap();
    let claimed = history.last().unwrap();
    assert_eq!(claimed.action, HistoryAction::Claimed);
    assert_eq!(claimed.actor, Actor::User, "the user started it");
    let (to, prompt) = fake.prompts.lock().unwrap()[0].clone();
    assert_eq!(to, "new-1");
    assert!(prompt.starts_with("[Task] T-1 Add login"), "{prompt}");
    assert!(prompt.contains("branch feat/t-1-add-login, created from main"));
    assert!(prompt.contains("task_land"));
    assert_eq!(fake.prefs.lock().unwrap()[0], SessionPrefs::default());
    assert_eq!(*fake.announced.lock().unwrap(), 1);
}

#[tokio::test]
async fn start_names_worktree_branch_and_session_title_after_the_task() {
    let s = setup("task-start-title-slug");
    add(
        &s.tasks,
        "- Refactor the naming of worktree and branch when creating sessions",
    );
    let fake = Fake::new(FailAt::Nothing, SendOutcome::Started);

    let started = start(&fake, &s.tasks, user_start("T-1")).await.unwrap();

    assert_eq!(
        started.branch,
        "refactor/t-1-naming-worktree-branch-creating-sessions"
    );
    let logged = fake.log();
    assert!(
        logged.iter().any(|line| line
            == "session T-1 Refactor the naming of worktree and branch when creating sessions"),
        "{logged:?}"
    );
}

#[tokio::test]
async fn queued_opening_prompt_still_counts_as_started() {
    let s = setup("task-start-queued");
    add(&s.tasks, "Busy");
    let fake = Fake::new(FailAt::Nothing, SendOutcome::Queued);

    let started = start(&fake, &s.tasks, user_start("T-1")).await.unwrap();

    assert!(started.queued);
    assert_eq!(fake.live_sessions(), ["new-1"]);
}

#[tokio::test]
async fn refusals_before_any_side_effect_leave_nothing_to_roll_back() {
    let s = setup("task-start-refuse");
    let blocker = add(&s.tasks, "First");
    let blocked = add(&s.tasks, "Second");
    s.tasks
        .add_blocker(&Actor::User, &blocked.id, blocked.version, &blocker.id)
        .unwrap();
    let held = add(&s.tasks, "Held");
    s.tasks
        .claim_with(
            super::store::ClaimRequest {
                claimant: OTHER,
                actor: &Actor::User,
                preclaim_by: None,
                worktree: None,
            },
            &held.id,
        )
        .unwrap();

    let fake = Fake::new(FailAt::Nothing, SendOutcome::Started);
    let err = start(&fake, &s.tasks, user_start("T-2")).await.unwrap_err();
    assert_eq!(err.code(), "not_ready");
    let err = start(&fake, &s.tasks, user_start("T-3")).await.unwrap_err();
    assert_eq!(err.code(), "already_claimed");
    let err = start(&fake, &s.tasks, user_start("T-9")).await.unwrap_err();
    assert_eq!(err.code(), "not_found");
    assert!(fake.log().is_empty(), "{:?}", fake.log());

    let no_git = Fake::new(FailAt::NoGit, SendOutcome::Started);
    let err = start(&no_git, &s.tasks, user_start("T-1"))
        .await
        .unwrap_err();
    assert_eq!(err.code(), "no_git");
    assert_eq!(no_git.log(), ["base"]);
    assert_nothing_left(&no_git, &s.tasks, &blocker.id);
}

#[tokio::test]
async fn a_stale_claim_is_taken_over() {
    let s = setup("task-start-stale");
    let task = add(&s.tasks, "Orphaned");
    s.tasks
        .claim_with(
            super::store::ClaimRequest {
                claimant: "session-dead",
                actor: &Actor::User,
                preclaim_by: None,
                worktree: None,
            },
            &task.id,
        )
        .unwrap();
    let fake = Fake::new(FailAt::Nothing, SendOutcome::Started);

    let started = start(&fake, &s.tasks, user_start("T-1")).await.unwrap();

    assert_eq!(started.task.claim.unwrap().session_id, "new-1");
}

#[tokio::test]
async fn failure_at_each_step_rolls_back_everything_before_it() {
    let cases = [
        (
            FailAt::Worktree,
            SendOutcome::Started,
            "start_failed",
            vec!["base", "worktree feat/t-1-step"],
        ),
        (
            FailAt::Session,
            SendOutcome::Started,
            "start_failed",
            vec![
                "base",
                "worktree feat/t-1-step",
                "session T-1 Step",
                "remove worktree",
            ],
        ),
        (
            FailAt::Nothing,
            SendOutcome::RetryLater("Agent process limit reached".into()),
            "retry_later",
            vec![
                "base",
                "worktree feat/t-1-step",
                "session T-1 Step",
                "send",
                "discard session",
                "remove worktree",
            ],
        ),
        (
            FailAt::Nothing,
            SendOutcome::Failed("connect failed: boom".into()),
            "start_failed",
            vec![
                "base",
                "worktree feat/t-1-step",
                "session T-1 Step",
                "send",
                "discard session",
                "remove worktree",
            ],
        ),
    ];
    for (fail, send, code, log) in cases {
        let s = setup("task-start-rollback");
        let task = add(&s.tasks, "Step");
        let fake = Fake::new(fail, send.clone());

        let err = start(&fake, &s.tasks, user_start("T-1")).await.unwrap_err();

        assert_eq!(err.code(), code, "{fail:?} {send:?}");
        assert_eq!(fake.log(), log, "{fail:?} {send:?}");
        assert_nothing_left(&fake, &s.tasks, &task.id);
        if matches!(send, SendOutcome::RetryLater(_) | SendOutcome::Failed(_)) {
            let last = s.tasks.history(&task.id).unwrap().pop().unwrap();
            assert_eq!(last.action, HistoryAction::Released);
            assert_eq!(last.actor, Actor::User);
        }
    }
}

#[tokio::test]
async fn losing_the_claim_race_rolls_back_session_and_worktree() {
    let s = setup("task-start-race");
    let task = add(&s.tasks, "Race");
    let fake = Fake::new(FailAt::ClaimRace, SendOutcome::Started);

    let err = start(&fake, &s.tasks, user_start("T-1")).await.unwrap_err();

    assert_eq!(err.code(), "already_claimed");
    assert!(fake.live_sessions().is_empty());
    assert!(fake.live_worktrees().is_empty());
    let after = s.tasks.resolve(&task.id).unwrap();
    assert_eq!(
        after.claim.unwrap().session_id,
        OTHER,
        "the winner keeps its claim"
    );
    assert!(!fake.log().contains(&"send".to_string()));
}

#[tokio::test]
async fn what_the_rollback_cannot_undo_is_reported_in_the_error() {
    let s = setup("task-start-leftover");
    let task = add(&s.tasks, "Dirty");
    let fake = Fake::new(
        FailAt::RemoveWorktree,
        SendOutcome::Failed("connect failed".into()),
    );

    let err = start(&fake, &s.tasks, user_start("T-1")).await.unwrap_err();

    assert_eq!(err.code(), "start_failed");
    assert!(err.to_string().contains("worktree left at"), "{err}");
    assert!(fake.live_sessions().is_empty());
    assert!(s.tasks.resolve(&task.id).unwrap().claim.is_none());
}

#[tokio::test]
async fn finishing_agent_starts_sessions_for_newly_ready_tasks_then_done_passes() {
    let s = setup("task-start-preclaim");
    let blocker = add(&s.tasks, "Build the API");
    let dependent = add(&s.tasks, "Use the API");
    s.tasks
        .add_blocker(&Actor::User, &dependent.id, dependent.version, &blocker.id)
        .unwrap();
    s.tasks.agent_claim(CALLER, "T-1").unwrap();
    let v = s.tasks.agent_get(CALLER, "T-1").unwrap().row.version;
    s.tasks
        .agent_update(
            CALLER,
            "T-1",
            AgentUpdate {
                version: v,
                patch: AgentPatch {
                    status: Some(TaskStatus::InReview),
                    ..AgentPatch::default()
                },
                ..AgentUpdate::default()
            },
        )
        .unwrap();
    let inherited = SessionPrefs {
        model_id: Some("grok-4".into()),
        provider_id: Some("official".into()),
        effort: Some("high".into()),
        permission_policy: Some("acceptEdits".into()),
    };
    let fake = Fake::new(FailAt::Nothing, SendOutcome::Started);

    let user = start(&fake, &s.tasks, user_start("T-2")).await.unwrap_err();
    assert_eq!(user.code(), "not_ready", "the user path never pre-claims");
    let started = start(
        &fake,
        &s.tasks,
        StartRequest {
            task_ref: "T-2".into(),
            actor: Actor::Session {
                session_id: CALLER.into(),
            },
            prefs: inherited.clone(),
        },
    )
    .await
    .unwrap();

    assert_eq!(started.task.claim.unwrap().session_id, "new-1");
    assert_eq!(fake.prefs.lock().unwrap()[0], inherited);
    let claimed = s.tasks.history(&dependent.id).unwrap().pop().unwrap();
    assert_eq!(
        claimed.actor,
        Actor::Session {
            session_id: CALLER.into()
        },
        "history names the session that started it"
    );
    let v = s.tasks.agent_get(CALLER, "T-1").unwrap().row.version;
    let done = s
        .tasks
        .agent_update(
            CALLER,
            "T-1",
            AgentUpdate {
                version: v,
                patch: AgentPatch {
                    status: Some(TaskStatus::Done),
                    ..AgentPatch::default()
                },
                review: Some("passed".into()),
                started: Some(vec!["T-2".into()]),
            },
        )
        .unwrap()
        .value;
    assert_eq!(done.task.status, TaskStatus::Done);
    assert_eq!(done.newly_ready[0].key, "T-2");
}

fn target(session_id: &str, worktree: Option<(&str, &str)>) -> AssignTarget {
    AssignTarget {
        session_id: session_id.into(),
        worktree: worktree.map(|(p, b)| (p.into(), b.into())),
    }
}

#[tokio::test]
async fn assign_claims_for_the_session_as_the_user_and_delivers_the_prompt() {
    let s = setup("task-assign");
    let plain = add(&s.tasks, "Docs");
    let in_tree = add(&s.tasks, "Feature");
    let fake = Fake::new(FailAt::Nothing, SendOutcome::Queued);

    let assigned = assign_task_session(
        fake.clone(),
        s.tasks.clone(),
        "T-1".into(),
        target(OTHER, None),
    )
    .await
    .unwrap();
    assert!(assigned.queued, "a busy session gets the prompt queued");
    assert_eq!(assigned.task.claim.unwrap().session_id, OTHER);
    let last = s.tasks.history(&plain.id).unwrap().pop().unwrap();
    assert_eq!(
        (last.action, last.actor),
        (HistoryAction::Claimed, Actor::User)
    );
    let (to, prompt) = fake.prompts.lock().unwrap()[0].clone();
    assert_eq!(to, OTHER);
    assert!(prompt.starts_with("[Task] T-1 Docs"), "{prompt}");
    assert!(
        !prompt.contains("worktree"),
        "no worktree sentence: {prompt}"
    );
    assert!(s.tasks.task_worktree(&plain.id).unwrap().is_none());

    assign_task_session(
        fake.clone(),
        s.tasks.clone(),
        in_tree.key.clone(),
        target(CALLER, Some(("/repo-wt", "feature-x"))),
    )
    .await
    .unwrap();
    let (_, prompt) = fake.prompts.lock().unwrap()[1].clone();
    assert!(
        prompt.contains("branch feature-x, created from main"),
        "{prompt}"
    );
    let recorded = s.tasks.task_worktree(&in_tree.id).unwrap().unwrap();
    assert_eq!(
        (recorded.worktree_path.as_str(), recorded.branch.as_str()),
        ("/repo-wt", "feature-x")
    );
    assert!(
        !recorded.owned,
        "an existing session's worktree is recorded for land only"
    );
    assert!(fake.live_sessions().is_empty(), "assign creates no session");
}

#[tokio::test]
async fn assign_that_cannot_deliver_releases_the_claim_it_made() {
    let s = setup("task-assign-fail");
    let task = add(&s.tasks, "Unlucky");
    let fake = Fake::new(FailAt::Nothing, SendOutcome::RetryLater("timed out".into()));

    let err = assign_task_session(
        fake.clone(),
        s.tasks.clone(),
        "T-1".into(),
        target(OTHER, None),
    )
    .await
    .unwrap_err();

    assert_eq!(err.code(), "retry_later");
    assert!(s.tasks.resolve(&task.id).unwrap().claim.is_none());

    let busy = add(&s.tasks, "Taken");
    s.tasks.agent_claim(CALLER, &busy.key).unwrap();
    let err = assign_task_session(
        fake.clone(),
        s.tasks.clone(),
        busy.key.clone(),
        target(OTHER, None),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), "already_claimed");
}

// ── Real steps: git worktree + session row on a temp repository ──────────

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

fn scratch_repo(home: &TestAppHome) -> PathBuf {
    let repo = home.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    git(&repo, &["config", "user.name", "Test"]);
    // Windows 默认 core.autocrlf 会把检出内容改成 CRLF，断言的 LF 内容会失配。
    git(&repo, &["config", "core.autocrlf", "false"]);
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
    repo
}

/// The App's worktree and session-row steps; the turn is faked.
struct LocalSteps {
    project: crate::store::Project,
    send: SendOutcome,
}

impl StartSteps for LocalSteps {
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
        self.send.clone()
    }

    fn locale(&self) -> String {
        "en".into()
    }

    fn announce(&self, _change: &TasksChanged) {}
}

#[tokio::test]
async fn start_records_its_sequence_and_base_commit_with_the_cursor_at_the_sequence() {
    let s = setup("task-start-point");
    let task = add(&s.tasks, "Add login");
    let n = s.tasks.ledger_head().unwrap();
    let fake = Fake::new(FailAt::Nothing, SendOutcome::Started);

    start(&fake, &s.tasks, user_start("T-1")).await.unwrap();

    let cursor = s.tasks.session_cursor(&task.id).unwrap().unwrap();
    assert_eq!(
        cursor.start,
        StartPoint {
            seq: n,
            base_commit: "c1".into()
        }
    );
    assert_eq!(cursor.cursor, n);
    assert_eq!(*fake.created_from.lock().unwrap(), ["c1"]);
}

#[tokio::test]
async fn a_land_between_the_read_and_the_create_leaves_the_start_point_unchanged() {
    let s = setup("task-start-interleave");
    let task = add(&s.tasks, "Add login");
    let n = s.tasks.ledger_head().unwrap();
    let fake = Fake::new(FailAt::Nothing, SendOutcome::Started);
    *fake.land_before_create.lock().unwrap() = true;

    start(&fake, &s.tasks, user_start("T-1")).await.unwrap();

    // The base moved to c2 and its entry was written after N; the worktree
    // was still cut from C = c1 and the cursor still starts at N.
    assert_eq!(*fake.head.lock().unwrap(), "c2");
    assert_eq!(*fake.created_from.lock().unwrap(), ["c1"]);
    let cursor = s.tasks.session_cursor(&task.id).unwrap().unwrap();
    assert_eq!(
        cursor.start,
        StartPoint {
            seq: n,
            base_commit: "c1".into()
        }
    );
    assert_eq!(cursor.cursor, n);
    assert!(s.tasks.ledger_head().unwrap() > n);
}

#[tokio::test]
async fn real_worktree_is_checked_out_at_the_recorded_base_commit() {
    let home = TestAppHome::new("task-start-real-commit");
    independent_mode();
    let repo = scratch_repo(&home);
    let project = crate::store::add_project(repo.to_string_lossy().to_string(), true).unwrap();
    let tasks = open_project(&project.path).unwrap();
    let task = add(&tasks, "Pin the base");
    let head = git(&repo, &["rev-parse", "HEAD"]);
    let steps = Arc::new(LocalSteps {
        project: project.clone(),
        send: SendOutcome::Started,
    });

    let started = start_task_session(
        steps,
        tasks.clone(),
        StartRequest {
            task_ref: "T-1".into(),
            actor: Actor::User,
            prefs: SessionPrefs::default(),
        },
    )
    .await
    .unwrap();

    let cursor = tasks.session_cursor(&task.id).unwrap().unwrap();
    assert_eq!(cursor.start.base_commit, head);
    assert_eq!(cursor.cursor, cursor.start.seq);
    assert_eq!(
        git(Path::new(&started.worktree_path), &["rev-parse", "HEAD"]),
        head
    );

    crate::commands::remove_created_worktree(&started.worktree_path).unwrap();
}

fn independent_mode() {
    let mut settings = crate::store::load_settings();
    settings.session_data_mode = "independent".into();
    crate::store::save_settings(&settings).unwrap();
}

#[tokio::test]
async fn real_start_binds_a_new_worktree_session_with_inherited_settings() {
    let home = TestAppHome::new("task-start-real");
    independent_mode();
    let repo = scratch_repo(&home);
    let project = crate::store::add_project(repo.to_string_lossy().to_string(), true).unwrap();
    let caller =
        crate::store::create_session(Some(project.id.clone()), Some("Caller".into()), false)
            .unwrap();
    let mut caller_meta = caller.clone();
    caller_meta.model_id = Some("grok-code-fast".into());
    caller_meta.effort = Some("low".into());
    caller_meta.permission_policy = Some("plan".into());
    crate::store::update_session_meta(&caller_meta).unwrap();
    let tasks = open_project(&project.path).unwrap();
    add(&tasks, "Add login");
    let steps = Arc::new(LocalSteps {
        project: project.clone(),
        send: SendOutcome::Started,
    });

    let started = start_task_session(
        steps,
        tasks.clone(),
        StartRequest {
            task_ref: "T-1".into(),
            actor: Actor::Session {
                session_id: caller.id.clone(),
            },
            prefs: SessionPrefs::inherited_from(&caller.id),
        },
    )
    .await
    .unwrap();

    let row = crate::store::load_sessions_index()
        .into_iter()
        .find(|s| s.id == started.session_id)
        .unwrap();
    assert_eq!(row.title, "T-1 Add login");
    assert_eq!(row.project_id.as_deref(), Some(project.id.as_str()));
    assert_eq!(row.source.as_deref(), Some(TASK_SESSION_SOURCE));
    assert_eq!(
        row.worktree_path.as_deref(),
        Some(started.worktree_path.as_str())
    );
    assert_eq!(row.worktree_branch.as_deref(), Some("feat/t-1-add-login"));
    assert_eq!(row.model_id.as_deref(), Some("grok-code-fast"));
    assert_eq!(row.effort.as_deref(), Some("low"));
    assert_eq!(row.permission_policy.as_deref(), Some("plan"));
    assert_eq!(started.base_branch, "main");
    assert!(Path::new(&started.worktree_path).is_dir());
    assert_eq!(
        git(
            Path::new(&started.worktree_path),
            &["branch", "--show-current"]
        ),
        "feat/t-1-add-login"
    );

    crate::commands::remove_created_worktree(&started.worktree_path).unwrap();
}

#[tokio::test]
async fn real_start_that_fails_to_send_removes_worktree_branch_and_session() {
    let home = TestAppHome::new("task-start-real-rollback");
    independent_mode();
    let repo = scratch_repo(&home);
    let project = crate::store::add_project(repo.to_string_lossy().to_string(), true).unwrap();
    let tasks = open_project(&project.path).unwrap();
    let task = add(&tasks, "Never runs");
    let sessions_before = crate::store::load_sessions_index().len();
    let steps = Arc::new(LocalSteps {
        project: project.clone(),
        send: SendOutcome::RetryLater("dispatch timed out".into()),
    });

    let err = start_task_session(steps, tasks.clone(), user_start("T-1"))
        .await
        .unwrap_err();

    assert_eq!(err.code(), "retry_later");
    assert_eq!(crate::store::load_sessions_index().len(), sessions_before);
    let worktrees = git(&repo, &["worktree", "list", "--porcelain"]);
    assert_eq!(worktrees.matches("worktree ").count(), 1, "{worktrees}");
    assert_eq!(git(&repo, &["branch", "--list", "feat/t-1-*"]), "");
    assert!(tasks.resolve(&task.id).unwrap().claim.is_none());
    assert!(tasks.task_worktree(&task.id).unwrap().is_none());
}
