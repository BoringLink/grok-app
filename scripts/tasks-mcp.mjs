#!/usr/bin/env node
/**
 * Tasks MCP — the Agent's handle on the project's task store (stdio).
 *
 * The Host owns the store (one SQLite file per project, ADR 0009) and serves
 * it on the loopback session API under `/v1/tasks`. This server turns those
 * routes into the `task_*` tools. The Host resolves the calling session to its
 * project (the project root, also from a worktree) and records every write as
 * that session; the Tasks tab updates live.
 *
 * The Host injects this script per session (see `tasks/mcp.rs`) and passes:
 *   GROK_APP_TASKS_ENDPOINT  path to `session-api.json` ({url, token, pid})
 *   GROK_APP_SESSION_ID      the app session these tools act as
 *
 * No dependencies: plain stdio JSON-RPC, same shape as pr-monitor-mcp.mjs.
 */

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const ENDPOINT_ENV = "GROK_APP_TASKS_ENDPOINT";
const SESSION_ENV = "GROK_APP_SESSION_ID";

/** Mirrors the route constants in `src-tauri/src/tasks/api.rs`. */
const ROUTES = {
  tasks: "/v1/tasks",
  next: "/v1/tasks/next",
  changes: "/v1/tasks/changes",
  spec: "/v1/tasks/spec",
  messages: "/v1/tasks/messages",
  task: "/v1/tasks/{task}",
  claim: "/v1/tasks/{task}/claim",
  split: "/v1/tasks/{task}/split",
  followUp: "/v1/tasks/{task}/follow-up",
  flagBreakdown: "/v1/tasks/{task}/flag-breakdown",
  handoff: "/v1/tasks/{task}/handoff",
  ackSpec: "/v1/tasks/{task}/ack-spec",
  scope: "/v1/tasks/{task}/scope",
  contract: "/v1/tasks/{task}/contract",
  fix: "/v1/tasks/{task}/fix",
  release: "/v1/tasks/{task}/release",
  land: "/v1/tasks/{task}/land",
  session: "/v1/tasks/{task}/session",
};

const STATUSES = ["backlog", "todo", "in_progress", "in_review", "done", "canceled"];

const WORKFLOW =
  "Tasks are this project's requirements, shared with the user and other sessions (keys like T-12; every tool accepts a key or an id). " +
  "Steps are your own plan for the current work: never create tasks for them. " +
  "Workflow: find work (task_next, or task_list with readyOnly), task_claim it before working, set in_progress. " +
  "When the work is finished set in_review and run a Reviewer subagent on your changes; fix what it finds. " +
  "Then merge the base branch into your branch, commit, and task_land it (fast-forwards the base branch; never pushes). " +
  "Once landed, call task_start_session for each task that becomes ready once this one is done (task_get → unblocksOnDone): every one must be claimed by a live session before done. " +
  "Finish with task_update: status done, review \"passed\", and started (the keys you started, [] when none). Once your turn ends, a task session started by task_start_session has its worktree removed, then is archived. " +
  "Agents cannot delete tasks; set canceled instead. Writes need the task's current version; on version_conflict re-read with task_get and retry.";

function env(name) {
  return String(process.env[name] ?? "").trim();
}

/** `{url, token}` from the endpoint file the Host wrote (0600, same user). */
function endpoint() {
  const file = env(ENDPOINT_ENV);
  if (!file) {
    throw new Error(
      `${ENDPOINT_ENV} is not set: this session has no Grok App host to talk to`,
    );
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`cannot read the host endpoint file (${file}): ${e.message}`);
  }
  const url = String(raw?.url ?? "").trim().replace(/\/+$/, "");
  const token = String(raw?.token ?? "").trim();
  if (!url || !token) {
    throw new Error(`host endpoint file (${file}) has no url/token`);
  }
  return { url, token };
}

function sessionId() {
  const sid = env(SESSION_ENV);
  if (!sid) {
    throw new Error(`${SESSION_ENV} is not set: cannot tell which session is acting`);
  }
  return sid;
}

function taskArg(args) {
  const task = String(args?.task ?? "").trim();
  if (!task) throw new Error("task is required: a key like T-12, or a task id");
  return task;
}

function route(template, task) {
  return template.replace("{task}", encodeURIComponent(task));
}

/** Host error body → `code: message`, with the keys of a ready_unclaimed refusal. */
function hostError(status, json, text) {
  const code = json?.code ? String(json.code) : `http_${status}`;
  const message = json?.message ? String(json.message) : text.trim() || `HTTP ${status}`;
  let out = `${code}: ${message}`;
  if (code === "ready_unclaimed" && Array.isArray(json?.keys)) {
    out += `\nready_unclaimed: ${JSON.stringify(json.keys)}`;
  }
  if (typeof json?.catchUp === "string" && json.catchUp) {
    out += `\n\n${json.catchUp}`;
  }
  return new Error(out);
}

/** One loopback call as this session. Returns parsed JSON or throws the typed error. */
async function call(method, path, { query = {}, body } = {}) {
  const { url, token } = endpoint();
  const params = new URLSearchParams({ session_id: sessionId() });
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
  }
  const res = await fetch(`${url}${path}?${params}`, {
    method,
    headers: { "content-type": "application/json", "x-grok-token": token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) throw hostError(res.status, json, text);
  return json;
}

const TASK_PROP = {
  type: "string",
  description: "Task key (e.g. T-12) or task id",
};
const STATUS_PROP = { type: "string", enum: STATUSES };

const TOOLS = [
  {
    name: "task_list",
    description:
      "List this project's tasks as compact rows (key, id, title, status, assignee, blocked, blockedBy keys, parent key, claim with `mine`/`stale`, version). Filter by status and/or readyOnly (not done/canceled, not assigned to the user, no unfinished blocker). " +
      WORKFLOW,
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "array", items: STATUS_PROP, description: "Only these statuses" },
        readyOnly: { type: "boolean", description: "Only ready tasks" },
      },
    },
  },
  {
    name: "task_get",
    description:
      "One task with its children, unblocksOnDone (tasks that become ready once it is done), fixedBy, its session's live soft claims (softClaims) and the newest history rows.",
    inputSchema: { type: "object", properties: { task: TASK_PROP }, required: ["task"] },
  },
  {
    name: "task_create",
    description:
      "Create a project task (a requirement, not one of your own steps). Optional parent (one level deep) and blockedBy tasks. A task cannot be created as done.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short requirement title" },
        status: { ...STATUS_PROP, description: "Defaults to todo" },
        parent: { type: "string", description: "Parent task key or id" },
        blockedBy: {
          type: "array",
          items: { type: "string" },
          description: "Keys or ids of tasks that must finish first",
        },
      },
      required: ["title"],
    },
  },
  {
    name: "task_update",
    description:
      "Change a task at its current version. Patch fields: title, status, assignee (none | me), parent (key, or null to clear), addBlockers, removeBlockers. " +
      "A task assigned to the user (assignee human) keeps its assignee: changing it fails with not_ready. " +
      "Setting status to done is gated: pass review \"passed\" (after a Reviewer subagent approved the work) and started (keys of the tasks you started sessions for, [] when none). " +
      "Every task that becomes ready once this one is done must already be claimed by a live session, or the call fails with ready_unclaimed and the task stays as it was: start or ensure a session claims each listed task, then retry. " +
      "The reply lists newlyReady tasks with their claims. To drop a task, set canceled (agents cannot delete).",
    inputSchema: {
      type: "object",
      properties: {
        task: TASK_PROP,
        version: { type: "integer", description: "The task's current version" },
        patch: {
          type: "object",
          properties: {
            title: { type: "string" },
            status: STATUS_PROP,
                assignee: { type: "string", enum: ["none", "me"] },
            parent: { type: ["string", "null"], description: "Parent key or id; null clears" },
            addBlockers: { type: "array", items: { type: "string" } },
            removeBlockers: { type: "array", items: { type: "string" } },
          },
        },
        review: {
          type: "string",
          enum: ["passed"],
          description: "Required when setting done",
        },
        started: {
          type: "array",
          items: { type: "string" },
          description: "Required when setting done; may be empty",
        },
      },
      required: ["task", "version", "patch"],
    },
  },
  {
    name: "task_claim",
    description:
      "Claim a ready task for this session before working on it: you become its one executing session and assignee. Fails with not_ready (blocked, finished, or assigned to the user) or already_claimed (another live session has it). A claim whose session is gone is taken over. " +
      "A task whose only unfinished blockers are your own claimed tasks in in_review that you already landed can be claimed too (pre-claim).",
    inputSchema: { type: "object", properties: { task: TASK_PROP }, required: ["task"] },
  },
  {
    name: "task_release",
    description:
      "Give up this session's claim on a task (for example when you stop working on it without finishing). Only your own claim can be released.",
    inputSchema: { type: "object", properties: { task: TASK_PROP }, required: ["task"] },
  },
  {
    name: "task_land",
    description:
      "Land your claimed in_review task: fast-forward its base branch to your task branch, in the main checkout when the base branch is checked out there. Never pushes, never forces; the task stays in_review and is marked landed. " +
      "Before calling, merge the base branch into your branch and commit. " +
      "Lands run one at a time per project: when another land runs or sessions are queued ahead, it fails at once with land_queued (your position and the task ahead); keep working, the host tells you the new base commit and when it is your turn, then merge the base and call task_land again. " +
      "Fails with main_dirty (the main checkout has uncommitted tracked changes; the user must commit or stash them), base_moved (the base branch has commits your branch lacks: merge it in, commit, retry) or conflict (the base branch cannot be fast-forwarded, e.g. it is checked out in another worktree).",
    inputSchema: { type: "object", properties: { task: TASK_PROP }, required: ["task"] },
  },
  {
    name: "task_next",
    description:
      "The ready task to pick up next: unclaimed (or claimed by a gone session), oldest first. Read only — claim it with task_claim.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "task_start_session",
    description:
      "Start a new session that works on a ready task: the host creates a git worktree on a new branch (from the main checkout's branch), opens a session there with your model, effort and permission mode, claims the task for it and sends it the task's opening prompt. All or nothing. " +
      "Use it for every task that becomes ready when your task is done (pre-claim applies: your own landed in_review blockers count as released). " +
      "Fails with not_ready, already_claimed, no_git (the project is not a local git repository) or retry_later (no free agent process; nothing was left behind, try again later).",
    inputSchema: { type: "object", properties: { task: TASK_PROP }, required: ["task"] },
  },
  {
    name: "task_split",
    description:
      "Split your claimed task into subtasks at its current version. The task keeps its claim, its blockers and the tasks that wait on it; each subtask becomes its child and inherits the task's unfinished blockers. " +
      "Fails with not_ready (you do not hold a live claim), version_conflict, invalid_input (no subtasks, a subtask, or a finished task). Nothing is written on failure.",
    inputSchema: {
      type: "object",
      properties: {
        task: TASK_PROP,
        version: { type: "integer", description: "The task's current version" },
        subtasks: { type: "array", items: { type: "string" }, description: "Titles of the subtasks" },
      },
      required: ["task", "version", "subtasks"],
    },
  },
  {
    name: "task_follow_up",
    description:
      "Create a follow-up task that waits for your claimed task: it becomes claimable only after your task is done or canceled. Fails with not_ready (no live claim), version_conflict or invalid_input. Nothing is written on failure.",
    inputSchema: {
      type: "object",
      properties: {
        task: TASK_PROP,
        version: { type: "integer", description: "The task's current version" },
        title: { type: "string", description: "Short requirement title of the follow-up" },
      },
      required: ["task", "version", "title"],
    },
  },
  {
    name: "task_flag_breakdown",
    description:
      "Say your claimed task's breakdown is wrong, with a reason. The host creates a re-plan task that blocks the unstarted dependents of your task (started ones are not blocked and are told through their claims). The flag stays on the task and shows in the Tasks tab. " +
      "Fails with not_ready (no live claim), version_conflict or invalid_input (blank or over 500 characters, or already flagged). Nothing is written on failure.",
    inputSchema: {
      type: "object",
      properties: {
        task: TASK_PROP,
        version: { type: "integer", description: "The task's current version" },
        reason: { type: "string", description: "Why the breakdown is wrong" },
      },
      required: ["task", "version", "reason"],
    },
  },
  {
    name: "task_handoff",
    description:
      "Write the handoff note for your claimed task (interfaces/contracts added or changed, decisions made, known follow-ups, summary). " +
      "The host fills in the merged commit and touched files from the actual land diff. Required before marking a landed worktree task done. " +
      "Fails with not_ready (no live claim), version_conflict or invalid_input (all fields empty).",
    inputSchema: {
      type: "object",
      properties: {
        task: TASK_PROP,
        version: { type: "integer", description: "The task's current version" },
        interfaces: { type: "string", description: "Interfaces and contracts added or changed" },
        decisions: { type: "string", description: "Key decisions made" },
        followUps: { type: "string", description: "Known follow-ups left for later tasks" },
        summary: { type: "string", description: "Optional extra notes" },
        contracts: {
          type: "array",
          description:
            "Contracts this task owes its dependents that your work changed: the dependent's key and the new contract text. Each dependent's claimant is told.",
          items: {
            type: "object",
            properties: {
              dependent: { type: "string", description: "Key of a task blocked by this one" },
              contract: { type: "string", description: "The new contract text" },
            },
            required: ["dependent", "contract"],
          },
        },
      },
      required: ["task", "version"],
    },
  },
  {
    name: "task_ack_spec",
    description:
      "Acknowledge the project's current spec revision for your claimed task with a verdict: unaffected, adjusted (work and declared scope updated), or needs_replan (flags the breakdown on the task). " +
      "Required before landing or marking done whenever the spec moved past your session's pinned revision (spec_changed). " +
      "Fails with not_ready (no live claim), version_conflict or invalid_input.",
    inputSchema: {
      type: "object",
      properties: {
        task: TASK_PROP,
        version: { type: "integer", description: "The task's current version" },
        revision: { type: "integer", description: "The current spec revision being acknowledged" },
        verdict: {
          type: "string",
          enum: ["unaffected", "adjusted", "needs_replan"],
          description: "Effect of the spec change on this task",
        },
        reason: { type: "string", description: "Optional reason (used when verdict is needs_replan)" },
      },
      required: ["task", "version", "revision", "verdict"],
    },
  },
  {
    name: "task_scope",
    description:
      "Declare the area your claimed task expects to change: worktree-relative paths, directories (src/auth/) or prefix globs (web/*). " +
      "Lands that touch it, and other sessions that start changing it, reach you as a task update; changing files outside it prompts you to widen it. " +
      "Replaces the previous area. Fails with not_ready (no live claim) or invalid_input (absolute paths, '..', more than 64 entries).",
    inputSchema: {
      type: "object",
      properties: {
        task: TASK_PROP,
        area: { type: "array", items: { type: "string" }, description: "Paths, directories or prefix globs" },
      },
      required: ["task", "area"],
    },
  },
  {
    name: "task_contract",
    description:
      "State what a task expects from one of its blockers (an interface, a file format, a behavior), or clear it by omitting contract. " +
      "The edge must exist (add the blocker with task_update first). The dependent's claimant is told when it changes; a blocker that changes the contract it owes declares it in task_handoff contracts instead. " +
      "Fails with version_conflict or invalid_input (no such edge, longer than 2000 characters).",
    inputSchema: {
      type: "object",
      properties: {
        task: { ...TASK_PROP, description: "The dependent task (key or id)" },
        version: { type: "integer", description: "The dependent task's current version" },
        blocker: { type: "string", description: "The blocker (key or id)" },
        contract: { type: "string", description: "What the task expects from the blocker; omit to clear" },
      },
      required: ["task", "version", "blocker"],
    },
  },
  {
    name: "task_fix",
    description:
      "Open a fix task for a done or landed task that turned out to be defective; done tasks are never reopened. " +
      "The fix records which task it fixes, blocks that task's unstarted dependents by default, and tells the sessions of started dependents. " +
      "Fails with invalid_input when the task is not done or landed.",
    inputSchema: {
      type: "object",
      properties: {
        task: { ...TASK_PROP, description: "The defective done task (key or id)" },
        title: { type: "string", description: "The fix task's title (default: Fix T-n: <title>)" },
        blockDependents: {
          type: "boolean",
          description: "Block the defective task's unstarted dependents on the fix (default true)",
        },
      },
      required: ["task"],
    },
  },
  {
    name: "task_send",
    description:
      "Send a short message to other running task sessions; nobody waits for an answer, it reaches them at their next turn boundary. " +
      "kind: intent (what you are about to change; with files it is a soft claim others see until it expires — it blocks nothing), notice (something you changed that others should know), question. " +
      "By default it goes to sessions on a dependency edge with your task and sessions whose scope overlaps yours; or name tasks in to; or set all (strictly rate-limited, last resort); or answer a message with replyTo. " +
      "Rate-limited per session and deduplicated; put details in your handoff instead of long messages. " +
      "Fails with invalid_input, not_found (unknown task or message), retry_later (rate limited).",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["intent", "notice", "question"], description: "Default notice" },
        text: { type: "string", description: "At most 1000 characters" },
        to: { type: "array", items: { type: "string" }, description: "Task keys to address instead of the default routing" },
        all: { type: "boolean", description: "Every running session of the project (rate-limited)" },
        replyTo: { type: "integer", description: "Answer this message id; goes to its sender only" },
        files: { type: "array", items: { type: "string" }, description: "Intent only: files the soft claim covers" },
        ttlMinutes: { type: "integer", description: "Intent soft claim lifetime (default 30, max 120)" },
      },
      required: ["text"],
    },
  },
  {
    name: "task_inbox",
    description:
      "Messages other sessions sent you (oldest first, after a message id) and the project's live soft claims. " +
      "New messages are also delivered to you at turn boundaries; use this to reread them or to check soft claims before you touch shared files.",
    inputSchema: {
      type: "object",
      properties: { after: { type: "integer", description: "Only messages with a larger id" } },
    },
  },
  {
    name: "task_changes",
    description:
      "Read the project's change record after a sequence number: task edits, lands (with touched files), contract and spec changes. " +
      "By default only entries that concern your running task (its edits, its blockers, lands in its scope) and after the snapshot your session started from. " +
      "Continue from scannedTo. Use this instead of re-reading the repository to learn what changed.",
    inputSchema: {
      type: "object",
      properties: {
        after: { type: "integer", description: "Entries after this sequence number (default: your session's snapshot)" },
        relevant: { type: "boolean", description: "Only entries that concern your running task (default true when you have one)" },
        limit: { type: "integer", description: "At most this many entries (default 50, max 200)" },
      },
    },
  },
  {
    name: "task_spec",
    description:
      "Read the project's recorded spec (SPEC.md): without section, the revision and every section id; with section, that section's text. " +
      "Reading a section adds it to your task's scope, so a later change to it reaches you. Fails with not_found for an unknown section.",
    inputSchema: {
      type: "object",
      properties: {
        section: { type: "string", description: "Section id (heading slug or explicit {#id})" },
      },
    },
  },
  {
    name: "task_handoff_read",
    description:
      "A task's handoff note (interfaces, decisions, touched files, follow-ups, land commit) and the contracts its dependents hold it to. " +
      "Cheaper than task_get when you only need what a blocker delivered.",
    inputSchema: { type: "object", properties: { task: TASK_PROP }, required: ["task"] },
  },
];

function pretty(value) {
  return JSON.stringify(value, null, 1);
}

async function runTool(name, args) {
  if (name === "task_list") {
    const status = Array.isArray(args?.status) ? args.status.join(",") : undefined;
    const result = await call("GET", ROUTES.tasks, {
      query: { status, ready_only: args?.readyOnly ? "true" : undefined },
    });
    const tasks = Array.isArray(result?.tasks) ? result.tasks : [];
    return tasks.length === 0 ? "No tasks match." : pretty(tasks);
  }

  if (name === "task_get") {
    return pretty(await call("GET", route(ROUTES.task, taskArg(args))));
  }

  if (name === "task_create") {
    const body = { title: String(args?.title ?? "") };
    if (args?.status !== undefined) body.status = args.status;
    if (args?.parent !== undefined) body.parent = args.parent;
    if (args?.blockedBy !== undefined) body.blockedBy = args.blockedBy;
    return pretty(await call("POST", ROUTES.tasks, { body }));
  }

  if (name === "task_update") {
    const version = Math.trunc(Number(args?.version));
    if (!Number.isFinite(version)) {
      throw new Error("version is required: read it with task_get or task_list");
    }
    const body = { version, patch: args?.patch ?? {} };
    if (args?.review !== undefined) body.review = args.review;
    if (args?.started !== undefined) body.started = args.started;
    const result = await call("PATCH", route(ROUTES.task, taskArg(args)), { body });
    const reply = pretty({ task: result?.task ?? null, newlyReady: result?.newlyReady ?? [] });
    return result?.catchUp ? `${reply}\n\n${result.catchUp}` : reply;
  }

  if (name === "task_claim") {
    return pretty(await call("POST", route(ROUTES.claim, taskArg(args))));
  }

  if (name === "task_release") {
    return pretty(await call("POST", route(ROUTES.release, taskArg(args))));
  }

  if (name === "task_land") {
    const result = await call("POST", route(ROUTES.land, taskArg(args)));
    const { catchUp, ...rest } = result ?? {};
    return catchUp ? `${pretty(rest)}\n\n${catchUp}` : pretty(result);
  }

  if (name === "task_next") {
    const result = await call("GET", ROUTES.next);
    return result?.task ? pretty(result.task) : "No ready, unclaimed task.";
  }

  if (name === "task_start_session") {
    return pretty(await call("POST", route(ROUTES.session, taskArg(args))));
  }

  if (name === "task_split" || name === "task_follow_up" || name === "task_flag_breakdown") {
    const version = Math.trunc(Number(args?.version));
    if (!Number.isFinite(version)) {
      throw new Error("version is required: read it with task_get or task_list");
    }
    const routeFor = {
      task_split: ROUTES.split,
      task_follow_up: ROUTES.followUp,
      task_flag_breakdown: ROUTES.flagBreakdown,
    }[name];
    const body =
      name === "task_split"
        ? { version, subtasks: args?.subtasks ?? [] }
        : name === "task_follow_up"
          ? { version, title: String(args?.title ?? "") }
          : { version, reason: String(args?.reason ?? "") };
    return pretty(await call("POST", route(routeFor, taskArg(args)), { body }));
  }

  if (name === "task_handoff") {
    const version = Math.trunc(Number(args?.version));
    if (!Number.isFinite(version)) {
      throw new Error("version is required: read it with task_get or task_list");
    }
    const body = { version };
    if (args?.interfaces !== undefined) body.interfaces = String(args.interfaces);
    if (args?.decisions !== undefined) body.decisions = String(args.decisions);
    if (args?.followUps !== undefined) body.followUps = String(args.followUps);
    if (args?.summary !== undefined) body.summary = String(args.summary);
    if (Array.isArray(args?.contracts)) {
      body.contracts = args.contracts.map((c) => ({
        dependent: String(c?.dependent ?? ""),
        contract: String(c?.contract ?? ""),
      }));
    }
    return pretty(await call("POST", route(ROUTES.handoff, taskArg(args)), { body }));
  }

  if (name === "task_ack_spec") {
    const version = Math.trunc(Number(args?.version));
    const revision = Math.trunc(Number(args?.revision));
    if (!Number.isFinite(version) || !Number.isFinite(revision)) {
      throw new Error("version and revision are required");
    }
    const body = { version, revision, verdict: String(args?.verdict ?? "") };
    if (args?.reason !== undefined) body.reason = String(args.reason);
    return pretty(await call("POST", route(ROUTES.ackSpec, taskArg(args)), { body }));
  }

  if (name === "task_contract") {
    const version = Math.trunc(Number(args?.version));
    if (!Number.isFinite(version)) {
      throw new Error("version is required: read it with task_get or task_list");
    }
    const body = { version, blocker: String(args?.blocker ?? "") };
    if (typeof args?.contract === "string") body.contract = args.contract;
    return pretty(await call("POST", route(ROUTES.contract, taskArg(args)), { body }));
  }

  if (name === "task_send") {
    const body = { text: String(args?.text ?? "") };
    if (typeof args?.kind === "string") body.kind = args.kind;
    if (Array.isArray(args?.to)) body.to = args.to.map(String);
    if (args?.all === true) body.all = true;
    if (Number.isFinite(Number(args?.replyTo)) && args?.replyTo !== null && args?.replyTo !== "") {
      body.replyTo = Math.trunc(Number(args.replyTo));
    }
    if (Array.isArray(args?.files)) body.files = args.files.map(String);
    if (Number.isFinite(Number(args?.ttlMinutes)) && args?.ttlMinutes !== null && args?.ttlMinutes !== "") {
      body.ttlMinutes = Math.trunc(Number(args.ttlMinutes));
    }
    return pretty(await call("POST", ROUTES.messages, { body }));
  }

  if (name === "task_inbox") {
    const after = Number(args?.after);
    const query = {};
    if (Number.isFinite(after) && args?.after !== null && args?.after !== "") query.after = Math.trunc(after);
    return pretty(await call("GET", ROUTES.messages, { query }));
  }

  if (name === "task_fix") {
    const body = {};
    if (typeof args?.title === "string") body.title = args.title;
    if (typeof args?.blockDependents === "boolean") body.blockDependents = args.blockDependents;
    return pretty(await call("POST", route(ROUTES.fix, taskArg(args)), { body }));
  }

  if (name === "task_scope") {
    const area = Array.isArray(args?.area) ? args.area.map(String) : [];
    return pretty(await call("POST", route(ROUTES.scope, taskArg(args)), { body: { area } }));
  }

  if (name === "task_changes") {
    const int = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.trunc(Number(v)) : undefined);
    const query = { after: int(args?.after), limit: int(args?.limit) };
    if (typeof args?.relevant === "boolean") query.relevant = String(args.relevant);
    return pretty(await call("GET", ROUTES.changes, { query }));
  }

  if (name === "task_spec") {
    const section = typeof args?.section === "string" ? args.section.trim() : undefined;
    return pretty(await call("GET", ROUTES.spec, { query: { section } }));
  }

  if (name === "task_handoff_read") {
    return pretty(await call("GET", route(ROUTES.handoff, taskArg(args))));
  }

  throw new Error(`unknown tool: ${name}`);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function toolResult(id, text, isError) {
  send({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: String(text) }], isError },
  });
}

async function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "tasks", version: "1.0.0" },
        instructions: WORKFLOW,
      },
    });
    return;
  }

  if (method === "notifications/initialized" || method === "initialized") {
    return;
  }

  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    try {
      toolResult(id, await runTool(params?.name, params?.arguments || {}), false);
    } catch (e) {
      toolResult(id, e?.message || String(e), true);
    }
    return;
  }

  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (id !== undefined && id !== null) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    void handle(JSON.parse(trimmed));
  } catch {
    // Ignore malformed input; the transport stays alive.
  }
});
