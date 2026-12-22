//! `/v1/tasks` routes end to end: a real loopback listener over a temp store,
//! driven over HTTP and through the embedded stdio MCP script.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

use reqwest::Method;
use serde_json::{json, Value};

use super::api::{router, TasksHost};
use super::types::*;
use super::{open_project, ProjectTasks};
use crate::test_support::TestAppHome;

const TOKEN: &str = "test-token";
const ME: &str = "session-me";
const OTHER: &str = "session-other";

struct FakeHost {
    projects: HashMap<String, PathBuf>,
    changes: Mutex<Vec<TasksChanged>>,
    finished: Mutex<Vec<(String, Actor)>>,
}

impl TasksHost for FakeHost {
    fn open_for_session(&self, session_id: &str) -> Result<ProjectTasks, TaskError> {
        let path = self
            .projects
            .get(session_id)
            .ok_or_else(|| TaskError::forbidden(format!("unknown session {session_id}")))?;
        Ok(open_project(&path.to_string_lossy())?.with_liveness(Arc::new(|_: &str| true)))
    }

    fn changed(&self, change: &TasksChanged) {
        self.changes.lock().unwrap().push(change.clone());
    }

    /// The route only forwards; the start itself is covered in
    /// `tests_session_start`. `T-404` stands in for a non-git project.
    fn start_session(
        &self,
        session_id: String,
        task_ref: String,
    ) -> futures_util::future::BoxFuture<'static, Result<Value, TaskError>> {
        Box::pin(async move {
            if task_ref == "T-404" {
                return Err(TaskError::no_git("not a git repository"));
            }
            Ok(json!({ "startedBy": session_id, "task": task_ref }))
        })
    }

    fn finished(&self, _tasks: &ProjectTasks, task_id: &str, actor: &Actor) {
        self.finished
            .lock()
            .unwrap()
            .push((task_id.to_string(), actor.clone()));
    }
}

struct Server {
    url: String,
    host: Arc<FakeHost>,
    project: PathBuf,
    client: reqwest::Client,
}

impl Server {
    async fn start(home: &TestAppHome) -> Self {
        let project = home.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let host = Arc::new(FakeHost {
            projects: [
                (ME.to_string(), project.clone()),
                (OTHER.to_string(), project.clone()),
            ]
            .into_iter()
            .collect(),
            changes: Mutex::new(Vec::new()),
            finished: Mutex::new(Vec::new()),
        });
        let app = router(TOKEN, host.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Self {
            url,
            host,
            project,
            client: reqwest::Client::new(),
        }
    }

    async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        session: Option<&str>,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut req = self
            .client
            .request(method, format!("{}{path}", self.url))
            .header("x-grok-token", TOKEN);
        if let Some(session) = session {
            req = req.query(&[("session_id", session)]);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let res = req.send().await.unwrap();
        let status = res.status().as_u16();
        (status, res.json().await.unwrap_or(Value::Null))
    }

    fn change_count(&self) -> usize {
        self.host.changes.lock().unwrap().len()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn routes_run_the_agent_workflow_and_announce_every_write() {
    let home = TestAppHome::new("tasks-api");
    let s = Server::start(&home).await;

    let (code, t1) = s
        .call(
            Method::POST,
            "/v1/tasks",
            Some(ME),
            Some(json!({ "title": "Build" })),
        )
        .await;
    assert_eq!((code, t1["key"].as_str()), (200, Some("T-1")));
    let (code, t2) = s
        .call(
            Method::POST,
            "/v1/tasks",
            Some(ME),
            Some(json!({ "title": "Use", "blockedBy": ["T-1"] })),
        )
        .await;
    assert_eq!(code, 200);
    assert_eq!(t2["blockedBy"], json!(["T-1"]));
    assert_eq!(s.change_count(), 2);

    let (_, list) = s
        .call(Method::GET, "/v1/tasks?ready_only=true", Some(ME), None)
        .await;
    let keys: Vec<&str> = list["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["key"].as_str().unwrap())
        .collect();
    assert_eq!(keys, ["T-1"]);
    let (_, next) = s.call(Method::GET, "/v1/tasks/next", Some(ME), None).await;
    assert_eq!(next["task"]["key"], "T-1");

    let (code, claimed) = s
        .call(Method::POST, "/v1/tasks/T-1/claim", Some(ME), None)
        .await;
    assert_eq!(code, 200);
    assert_eq!(claimed["claim"]["mine"], true);
    assert_eq!(claimed["assignee"], "me");
    let (code, err) = s
        .call(Method::POST, "/v1/tasks/T-1/claim", Some(OTHER), None)
        .await;
    assert_eq!((code, err["code"].as_str()), (409, Some("already_claimed")));
    let (code, err) = s
        .call(Method::POST, "/v1/tasks/T-2/claim", Some(OTHER), None)
        .await;
    assert_eq!((code, err["code"].as_str()), (409, Some("not_ready")));
    assert_eq!(s.change_count(), 3);

    let v = claimed["version"].as_i64().unwrap();
    let (code, err) = s
        .call(
            Method::PATCH,
            "/v1/tasks/T-1",
            Some(ME),
            Some(json!({ "version": v, "patch": { "status": "done" }, "started": [] })),
        )
        .await;
    assert_eq!((code, err["code"].as_str()), (409, Some("review_required")));
    let (code, err) = s
        .call(
            Method::PATCH,
            "/v1/tasks/t-1",
            Some(ME),
            Some(json!({ "version": v, "patch": { "status": "done" }, "review": "passed", "started": [] })),
        )
        .await;
    assert_eq!((code, err["code"].as_str()), (409, Some("ready_unclaimed")));
    assert_eq!(err["keys"], json!(["T-2"]));
    assert!(err["message"].as_str().unwrap().contains("T-2"));
    let (code, err) = s
        .call(
            Method::PATCH,
            "/v1/tasks/T-1",
            Some(ME),
            Some(json!({ "version": v + 5, "patch": { "title": "x" } })),
        )
        .await;
    assert_eq!(
        (code, err["code"].as_str()),
        (409, Some("version_conflict"))
    );
    assert_eq!(s.change_count(), 3, "refused writes announce nothing");

    let (_, got) = s.call(Method::GET, "/v1/tasks/T-1", Some(ME), None).await;
    assert_eq!(got["status"], "todo");
    assert_eq!(got["unblocksOnDone"], json!(["T-2"]));
    assert_eq!(
        got["history"].as_array().unwrap().last().unwrap()["action"],
        "claimed"
    );
    assert_eq!(
        got["history"].as_array().unwrap().last().unwrap()["actor"],
        "me"
    );

    // Unblock T-1 by removing the relation, then finish with nothing newly ready.
    let (_, t2_now) = s.call(Method::GET, "/v1/tasks/T-2", Some(ME), None).await;
    let (code, _) = s
        .call(
            Method::PATCH,
            "/v1/tasks/T-2",
            Some(ME),
            Some(json!({ "version": t2_now["version"], "patch": { "removeBlockers": ["T-1"] } })),
        )
        .await;
    assert_eq!(code, 200);
    let (code, done) = s
        .call(
            Method::PATCH,
            &format!("/v1/tasks/{}", t1["id"].as_str().unwrap()),
            Some(ME),
            Some(json!({ "version": v, "patch": { "status": "done" }, "review": "passed", "started": [] })),
        )
        .await;
    assert_eq!(code, 200, "{done}");
    assert_eq!(done["task"]["status"], "done");
    assert_eq!(done["newlyReady"], json!([]));
    assert_eq!(s.change_count(), 5);
    assert_eq!(
        *s.host.finished.lock().unwrap(),
        vec![(
            t1["id"].as_str().unwrap().to_string(),
            Actor::Session {
                session_id: ME.into()
            }
        )],
        "done hands the task to the host's finish step"
    );
    let (code, err) = s
        .call(Method::POST, "/v1/tasks/T-1/land", Some(ME), None)
        .await;
    assert_eq!((code, err["code"].as_str()), (400, Some("invalid_input")));
    let (code, err) = s
        .call(Method::POST, "/v1/tasks/T-1/land", Some(OTHER), None)
        .await;
    assert_eq!((code, err["code"].as_str()), (409, Some("already_claimed")));
    assert_eq!(s.change_count(), 5, "refused lands announce nothing");
    let last = s.host.changes.lock().unwrap().last().unwrap().clone();
    assert_eq!(last.task_ids, vec![t1["id"].as_str().unwrap().to_string()]);
    assert_eq!(
        last.project_key,
        super::project_key(&s.project.to_string_lossy()).unwrap().0
    );

    let (code, released) = s
        .call(Method::POST, "/v1/tasks/T-1/release", Some(ME), None)
        .await;
    assert_eq!(code, 200);
    assert_eq!(released["claim"], Value::Null);
}

#[tokio::test(flavor = "multi_thread")]
async fn routes_refuse_delete_strangers_and_bad_tokens_but_ui_delete_works() {
    let home = TestAppHome::new("tasks-api-refuse");
    let s = Server::start(&home).await;
    let (_, task) = s
        .call(
            Method::POST,
            "/v1/tasks",
            Some(ME),
            Some(json!({ "title": "Keep me" })),
        )
        .await;

    let (code, err) = s
        .call(Method::DELETE, "/v1/tasks/T-1", Some(ME), None)
        .await;
    assert_eq!((code, err["code"].as_str()), (403, Some("forbidden")));
    let (code, _) = s.call(Method::GET, "/v1/tasks/T-1", Some(ME), None).await;
    assert_eq!(code, 200, "agent delete left the task in place");

    let (code, err) = s
        .call(Method::GET, "/v1/tasks", Some("stranger"), None)
        .await;
    assert_eq!((code, err["code"].as_str()), (403, Some("forbidden")));
    let (code, err) = s.call(Method::GET, "/v1/tasks", None, None).await;
    assert_eq!((code, err["code"].as_str()), (400, Some("invalid_input")));
    let (code, err) = s.call(Method::GET, "/v1/tasks/T-9", Some(ME), None).await;
    assert_eq!((code, err["code"].as_str()), (404, Some("not_found")));
    let (code, err) = s
        .call(
            Method::POST,
            "/v1/tasks",
            Some(ME),
            Some(json!({ "title": 7 })),
        )
        .await;
    assert_eq!((code, err["code"].as_str()), (400, Some("invalid_input")));
    let res = s
        .client
        .get(format!("{}/v1/tasks?session_id={ME}", s.url))
        .header("x-grok-token", "wrong")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 401);

    let tasks = open_project(&s.project.to_string_lossy()).unwrap();
    tasks
        .delete(
            &Actor::User,
            task["id"].as_str().unwrap(),
            task["version"].as_i64().unwrap(),
        )
        .unwrap();
    let (code, _) = s.call(Method::GET, "/v1/tasks/T-1", Some(ME), None).await;
    assert_eq!(code, 404);
}

fn node_available() -> bool {
    Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
}

fn tool_call(id: u64, name: &str, arguments: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call",
            "params": { "name": name, "arguments": arguments } })
}

fn tool_text(reply: &Value) -> (bool, String) {
    let result = &reply["result"];
    (
        result["isError"].as_bool().unwrap(),
        result["content"][0]["text"].as_str().unwrap().to_string(),
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn stdio_script_lists_and_calls_tools_against_the_routes() {
    if !node_available() {
        eprintln!("node not on PATH; the stdio script test needs it");
        return;
    }
    let home = TestAppHome::new("tasks-api-script");
    let s = Server::start(&home).await;
    let url = s.url.clone();
    let requests = vec![
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        tool_call(3, "task_create", json!({ "title": "From the script" })),
        tool_call(4, "task_claim", json!({ "task": "T-1" })),
        tool_call(
            5,
            "task_update",
            json!({ "task": "T-1", "version": 2, "patch": { "status": "done" }, "started": [] }),
        ),
        tool_call(
            6,
            "task_update",
            json!({ "task": "T-1", "version": 2, "patch": { "status": "done" },
                    "review": "passed", "started": [] }),
        ),
        tool_call(7, "task_list", json!({ "status": ["done"] })),
        tool_call(8, "task_next", json!({})),
        tool_call(9, "task_start_session", json!({ "task": "T-7" })),
        tool_call(10, "task_start_session", json!({ "task": "T-404" })),
        tool_call(
            11,
            "task_split",
            json!({ "task": "T-404", "version": 1, "subtasks": ["a"] }),
        ),
        tool_call(
            12,
            "task_follow_up",
            json!({ "task": "T-404", "version": 1, "title": "next" }),
        ),
        tool_call(
            13,
            "task_flag_breakdown",
            json!({ "task": "T-404", "version": 1, "reason": "wrong" }),
        ),
        tool_call(
            14,
            "task_handoff",
            json!({ "task": "T-404", "version": 1, "summary": "done" }),
        ),
        tool_call(
            15,
            "task_ack_spec",
            json!({ "task": "T-404", "version": 1, "revision": 1, "verdict": "unaffected" }),
        ),
        tool_call(
            16,
            "task_scope",
            json!({ "task": "T-404", "area": ["src/"] }),
        ),
        tool_call(
            17,
            "task_contract",
            json!({ "task": "T-404", "version": 1, "blocker": "T-1", "contract": "x" }),
        ),
        tool_call(18, "task_handoff_read", json!({ "task": "T-404" })),
        tool_call(19, "task_spec", json!({ "section": "nope" })),
        tool_call(20, "task_changes", json!({ "after": 0, "limit": 2 })),
        tool_call(21, "task_fix", json!({ "task": "T-404" })),
        tool_call(22, "task_send", json!({ "text": "hi", "to": ["T-404"] })),
        tool_call(23, "task_inbox", json!({})),
    ];
    let home_path = home.path().to_path_buf();
    let replies = tokio::task::spawn_blocking(move || run_script(&home_path, &url, &requests))
        .await
        .unwrap();

    assert!(replies[0]["result"]["instructions"]
        .as_str()
        .unwrap()
        .contains("task_claim"));
    let tools: Vec<&str> = replies[1]["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        tools,
        [
            "task_list",
            "task_get",
            "task_create",
            "task_update",
            "task_claim",
            "task_release",
            "task_land",
            "task_next",
            "task_start_session",
            "task_split",
            "task_follow_up",
            "task_flag_breakdown",
            "task_handoff",
            "task_ack_spec",
            "task_scope",
            "task_contract",
            "task_fix",
            "task_send",
            "task_inbox",
            "task_changes",
            "task_spec",
            "task_handoff_read"
        ]
    );
    let (is_error, text) = tool_text(&replies[2]);
    assert!(!is_error && text.contains("\"T-1\""), "{text}");
    let (is_error, text) = tool_text(&replies[3]);
    assert!(!is_error && text.contains("\"mine\": true"), "{text}");
    let (is_error, text) = tool_text(&replies[4]);
    assert!(is_error && text.starts_with("review_required:"), "{text}");
    let (is_error, text) = tool_text(&replies[5]);
    assert!(!is_error && text.contains("\"newlyReady\": []"), "{text}");
    let (is_error, text) = tool_text(&replies[6]);
    assert!(!is_error && text.contains("From the script"), "{text}");
    let (_, text) = tool_text(&replies[7]);
    assert_eq!(text, "No ready, unclaimed task.");
    let (is_error, text) = tool_text(&replies[8]);
    assert!(
        !is_error && text.contains("\"startedBy\": \"session-me\""),
        "{text}"
    );
    assert!(text.contains("\"task\": \"T-7\""), "{text}");
    let (is_error, text) = tool_text(&replies[9]);
    assert!(is_error && text.starts_with("no_git:"), "{text}");
    // The graph tools reach the task lookup through their routes: a missing
    // task is `not_found`, not a missing route.
    for reply in &replies[10..19] {
        let (is_error, text) = tool_text(reply);
        assert!(is_error && text.starts_with("not_found:"), "{text}");
    }
    let (is_error, text) = tool_text(&replies[19]);
    assert!(
        !is_error && text.contains("\"relevant\": false") && text.contains("\"seq\": 1"),
        "{text}"
    );
    let (is_error, text) = tool_text(&replies[20]);
    assert!(is_error && text.starts_with("not_found:"), "{text}");
    let (is_error, text) = tool_text(&replies[21]);
    assert!(is_error && text.starts_with("not_found:"), "{text}");
    let (is_error, text) = tool_text(&replies[22]);
    assert!(
        !is_error && text.contains("\"messages\": []") && text.contains("\"softClaims\": []"),
        "{text}"
    );
    assert_eq!(s.change_count(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn session_route_forwards_the_caller_and_maps_start_errors() {
    let home = TestAppHome::new("tasks-api-session");
    let s = Server::start(&home).await;

    let (code, body) = s
        .call(Method::POST, "/v1/tasks/T-3/session", Some(OTHER), None)
        .await;
    assert_eq!(code, 200);
    assert_eq!(body, json!({ "startedBy": OTHER, "task": "T-3" }));

    let (code, err) = s
        .call(Method::POST, "/v1/tasks/T-404/session", Some(ME), None)
        .await;
    assert_eq!((code, err["code"].as_str()), (409, Some("no_git")));
    assert_eq!(err["message"], "not a git repository");

    let (code, err) = s
        .call(Method::POST, "/v1/tasks/T-3/session", None, None)
        .await;
    assert_eq!((code, err["code"].as_str()), (400, Some("invalid_input")));
    let res = s
        .client
        .post(format!("{}/v1/tasks/T-3/session?session_id={ME}", s.url))
        .header("x-grok-token", "wrong")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 401);
}

#[test]
fn start_errors_carry_their_codes_and_statuses() {
    let cases = [
        (TaskError::no_git("x"), "no_git", 409),
        (TaskError::retry_later("x"), "retry_later", 503),
        (TaskError::start_failed("x"), "start_failed", 500),
    ];
    for (error, code, status) in cases {
        assert_eq!(error.code(), code);
        let value = serde_json::to_value(&error).unwrap();
        assert_eq!(value["code"], code);
        assert_eq!(value["message"], "x");
        assert_eq!(super::api::status_code_of(&error), status);
    }
}

/// Runs the embedded script as the agent would; one reply per request.
fn run_script(home: &std::path::Path, url: &str, requests: &[Value]) -> Vec<Value> {
    let script = super::mcp::write_script(&home.join("mcp-tasks")).unwrap();
    let endpoint = home.join("session-api.json");
    std::fs::write(&endpoint, json!({ "url": url, "token": TOKEN }).to_string()).unwrap();
    let mut child = Command::new("node")
        .arg(&script)
        .env(super::mcp::TASKS_ENDPOINT_ENV, &endpoint)
        .env(super::mcp::SESSION_ENV, ME)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut replies = Vec::new();
    for request in requests {
        writeln!(stdin, "{request}").unwrap();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        replies.push(serde_json::from_str(&line).unwrap());
    }
    drop(stdin);
    let _ = child.wait();
    replies
}
