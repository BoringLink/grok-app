import { describe, expect, it } from "vitest";
import {
  TASK_STATUSES,
  blockerCandidates,
  buildTaskSessionChips,
  canStartTaskSession,
  taskSessionChipsSignature,
  type SessionTaskClaim,
  describeTaskHistory,
  groupTasksByStatus,
  isTasksChangeForProject,
  parentCandidates,
  taskActorLabel,
  taskAssigneeLabel,
  taskChildren,
  taskErrorCode,
  taskLandBadges,
  taskStatusLabelKey,
  unfinishedBlockers,
  visibleTaskHistory,
  type ProjectTask,
  type TaskHistoryEntry,
} from "./projectTasks";

function task(partial: Partial<ProjectTask> & Pick<ProjectTask, "seq">): ProjectTask {
  return {
    id: `id-${partial.seq}`,
    key: `T-${partial.seq}`,
    title: `Task ${partial.seq}`,
    status: "todo",
    assignee: { kind: "none" },
    source: "local",
    externalId: null,
    createdBy: { kind: "user" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    version: 1,
    parentId: null,
    blockedBy: [],
    blocked: false,
    claim: null,
    landState: null,
    cleanup: null,
    worktree: null,
    ...partial,
  };
}

const tr = (key: string, vars?: Record<string, string>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

describe("relations", () => {
  it("lists only unfinished blockers as what keeps a task blocked", () => {
    const tasks = [
      task({ seq: 1, blockedBy: ["id-2", "id-3", "id-4"], blocked: true }),
      task({ seq: 2, status: "done" }),
      task({ seq: 3, status: "in_progress" }),
      task({ seq: 4, status: "canceled" }),
    ];
    expect(unfinishedBlockers(tasks[0]!, tasks).map((t) => t.key)).toEqual(["T-3"]);
    expect(unfinishedBlockers(tasks[1]!, tasks)).toEqual([]);
  });

  it("offers blockers that are not the task, not already blockers, and not waiting on it", () => {
    // T-2 waits on T-1 directly, T-3 through T-2: either as T-1's blocker is a cycle.
    const tasks = [
      task({ seq: 1, blockedBy: ["id-4"] }),
      task({ seq: 2, blockedBy: ["id-1"] }),
      task({ seq: 3, blockedBy: ["id-2"] }),
      task({ seq: 4 }),
      task({ seq: 5 }),
    ];
    expect(blockerCandidates(tasks[0]!, tasks).map((t) => t.key)).toEqual(["T-5"]);
  });

  it("offers parents one level deep", () => {
    const tasks = [
      task({ seq: 1 }),
      task({ seq: 2, parentId: "id-1" }),
      task({ seq: 3 }),
      task({ seq: 4 }),
    ];
    // A child cannot be a parent; the current parent is not offered again.
    expect(parentCandidates(tasks[3]!, tasks).map((t) => t.key)).toEqual(["T-1", "T-3"]);
    expect(parentCandidates(tasks[1]!, tasks).map((t) => t.key)).toEqual(["T-3", "T-4"]);
    // A parent cannot get a parent.
    expect(parentCandidates(tasks[0]!, tasks)).toEqual([]);
    expect(taskChildren(tasks[0]!, tasks).map((t) => t.key)).toEqual(["T-2"]);
  });
});

describe("history text", () => {
  const entry = (
    over: Partial<TaskHistoryEntry> & Pick<TaskHistoryEntry, "changes">,
  ): TaskHistoryEntry => ({
    id: 1,
    taskId: "id-1",
    action: "updated",
    actor: { kind: "user" },
    at: "2026-12-19T00:00:00.000Z",
    ...over,
  });

  it("names the actor as the user or a short session id", () => {
    expect(taskActorLabel({ kind: "user" }, tr)).toBe("projectTasks.actor.user");
    expect(taskActorLabel({ kind: "session", sessionId: "0193f2aa-bbbb" }, tr)).toBe(
      'projectTasks.actor.session:{"id":"0193f2aa"}',
    );
  });

  it("summarizes creation in one line", () => {
    const lines = describeTaskHistory(
      entry({
        action: "created",
        changes: [{ field: "title", from: null, to: "a" }],
      }),
      tr,
    );
    expect(lines).toEqual(["projectTasks.history.created"]);
  });

  it("describes field changes with labels and keys", () => {
    const lines = describeTaskHistory(
      entry({
        changes: [
          { field: "title", from: "a", to: "b" },
          { field: "status", from: "todo", to: "done" },
          { field: "assignee", from: { kind: "none" }, to: { kind: "human" } },
          { field: "parent", from: null, to: "T-4" },
          { field: "parent", from: "T-4", to: null },
          { field: "parent", from: "T-4", to: "T-5" },
          { field: "blocker", from: null, to: "T-2" },
          { field: "blocker", from: "T-2", to: null },
          { field: "claim", from: null, to: { sessionId: "abcdef1234" } },
          { field: "claim", from: { sessionId: "abcdef1234" }, to: null },
          { field: "mystery", from: 1, to: 2 },
        ],
      }),
      tr,
    );
    expect(lines).toEqual([
      'projectTasks.history.title:{"from":"a","to":"b"}',
      'projectTasks.history.status:{"from":"projectTasks.status.todo","to":"projectTasks.status.done"}',
      'projectTasks.history.assignee:{"from":"projectTasks.assignee.none","to":"projectTasks.assignee.human"}',
      'projectTasks.history.parentSet:{"key":"T-4"}',
      'projectTasks.history.parentCleared:{"key":"T-4"}',
      'projectTasks.history.parentChanged:{"from":"T-4","to":"T-5"}',
      'projectTasks.history.blockerAdded:{"key":"T-2"}',
      'projectTasks.history.blockerRemoved:{"key":"T-2"}',
      'projectTasks.history.claimed:{"id":"abcdef12"}',
      'projectTasks.history.released:{"id":"abcdef12"}',
      'projectTasks.history.fieldChanged:{"field":"mystery"}',
    ]);
  });

  it("hides retired fields and drops updates left with nothing to show", () => {
    const created = entry({
      id: 1,
      action: "created",
      changes: [
        { field: "title", from: null, to: "a" },
        { field: "priority", from: null, to: 0 },
      ],
    });
    const onlyRetired = entry({ id: 2, changes: [{ field: "priority", from: 0, to: 1 }] });
    const mixed = entry({
      id: 3,
      changes: [
        { field: "priority", from: 1, to: 2 },
        { field: "title", from: "a", to: "b" },
      ],
    });
    const visible = visibleTaskHistory([created, onlyRetired, mixed]);
    expect(visible.map((e) => e.id)).toEqual([1, 3]);
    expect(visible[1]!.changes).toEqual([{ field: "title", from: "a", to: "b" }]);
    expect(describeTaskHistory(visible[0]!, tr)).toEqual(["projectTasks.history.created"]);
  });

  it("describes an agent's Done record: review and the tasks it started", () => {
    const lines = describeTaskHistory(
      entry({
        actor: { kind: "session", sessionId: "0193f2aa-bbbb" },
        changes: [
          { field: "status", from: "in_review", to: "done" },
          { field: "review", from: null, to: "passed" },
          { field: "started", from: null, to: ["T-3", "T-4"] },
        ],
      }),
      tr,
    );
    expect(lines).toEqual([
      'projectTasks.history.status:{"from":"projectTasks.status.inReview","to":"projectTasks.status.done"}',
      "projectTasks.history.reviewPassed",
      'projectTasks.history.started:{"keys":"T-3, T-4"}',
    ]);
    expect(
      describeTaskHistory(entry({ changes: [{ field: "started", from: null, to: [] }] }), tr),
    ).toEqual(["projectTasks.history.startedNone"]);
  });

  it("describes the branch a task session started on", () => {
    const lines = describeTaskHistory(
      entry({
        action: "claimed",
        changes: [
          { field: "claim", from: null, to: { sessionId: "0193f2aa-bbbb" } },
          { field: "branch", from: null, to: { branch: "t-3-login", base: "main" } },
        ],
      }),
      tr,
    );
    expect(lines).toEqual([
      'projectTasks.history.claimed:{"id":"0193f2aa"}',
      'projectTasks.history.branch:{"branch":"t-3-login","base":"main"}',
    ]);
  });

  it("describes a land, an archive and the cleanup flags", () => {
    const landed = describeTaskHistory(
      entry({
        action: "landed",
        changes: [
          {
            field: "land",
            from: null,
            to: { commit: "0123456789abcdef", branch: "t-3-login", base: "main" },
          },
        ],
      }),
      tr,
    );
    expect(landed).toEqual([
      'projectTasks.history.landed:{"branch":"t-3-login","base":"main","commit":"01234567"}',
    ]);
    const archived = describeTaskHistory(
      entry({
        action: "archived",
        changes: [
          { field: "claim", from: { sessionId: "0193f2aa-bbbb" }, to: null },
          { field: "archive", from: null, to: { sessionId: "0193f2aa-bbbb", branch: "t-3-login" } },
        ],
      }),
      tr,
    );
    expect(archived).toEqual([
      'projectTasks.history.released:{"id":"0193f2aa"}',
      'projectTasks.history.archived:{"id":"0193f2aa","branch":"t-3-login"}',
    ]);
    const failed = describeTaskHistory(
      entry({
        changes: [
          { field: "cleanup", from: null, to: "failed" },
          { field: "cleanupDetail", from: null, to: "worktree kept at /wt" },
        ],
      }),
      tr,
    );
    expect(failed).toEqual([
      "projectTasks.history.cleanupFailed",
      'projectTasks.history.cleanupDetail:{"detail":"worktree kept at /wt"}',
    ]);
    expect(
      describeTaskHistory(entry({ changes: [{ field: "cleanup", from: null, to: "kept_worktree" }] }), tr),
    ).toEqual(["projectTasks.history.cleanupKept"]);
  });
});

describe("land badges", () => {
  const wt = { sessionId: "s-task", branch: "t-1-login", baseBranch: "main" };
  const kinds = (t: ProjectTask) => taskLandBadges(t, tr).map((b) => b.kind);

  it("marks landed tasks and done tasks whose branch never landed", () => {
    expect(kinds(task({ seq: 1, status: "in_review", landState: "landed", worktree: wt }))).toEqual([
      "landed",
    ]);
    expect(kinds(task({ seq: 2, status: "done", landState: "landed" }))).toEqual(["landed"]);
    expect(kinds(task({ seq: 3, status: "done", worktree: wt }))).toEqual(["not_landed"]);
    expect(kinds(task({ seq: 4, status: "in_review", worktree: wt }))).toEqual([]);
    expect(kinds(task({ seq: 5, status: "done" }))).toEqual([]);
  });

  it("links a kept or uncleaned worktree to the session holding it", () => {
    const kept = taskLandBadges(
      task({ seq: 1, status: "canceled", cleanup: "kept_worktree", worktree: wt }),
      tr,
    );
    expect(kept.map((b) => [b.kind, b.sessionId])).toEqual([["kept_worktree", "s-task"]]);
    const failed = taskLandBadges(
      task({ seq: 2, status: "done", landState: "landed", cleanup: "failed", worktree: wt }),
      tr,
    );
    expect(failed.map((b) => [b.kind, b.sessionId])).toEqual([
      ["landed", null],
      ["cleanup_failed", "s-task"],
    ]);
  });
});

describe("task sessions", () => {
  it("offers Start session only for ready tasks no live session holds", () => {
    const live = { sessionId: "s", claimedAt: "", stale: false };
    expect(canStartTaskSession(task({ seq: 1 }))).toBe(true);
    expect(canStartTaskSession(task({ seq: 2, claim: { ...live, stale: true } }))).toBe(true);
    expect(canStartTaskSession(task({ seq: 3, claim: live }))).toBe(false);
    expect(canStartTaskSession(task({ seq: 4, blocked: true }))).toBe(false);
    expect(canStartTaskSession(task({ seq: 5, status: "done" }))).toBe(false);
    expect(canStartTaskSession(task({ seq: 6, status: "canceled" }))).toBe(false);
    expect(canStartTaskSession(task({ seq: 7, assignee: { kind: "human" } }))).toBe(false);
    expect(canStartTaskSession(task({ seq: 8, status: "in_review" }))).toBe(true);
  });

  const claim = (sessionId: string, key: string, title: string): SessionTaskClaim => ({
    projectPath: "/p",
    sessionId,
    taskId: `id-${key}`,
    key,
    title,
    status: "in_progress",
  });

  it("builds one chip per session with the key and the full title", () => {
    const chips = buildTaskSessionChips([
      claim("a", "T-12", "Add login"),
      claim("b", "T-10", "Docs"),
      claim("b", "T-3", "Fix build"),
    ], tr);
    expect(chips.get("a")).toEqual({
      label: "T-12",
      title: "T-12 Add login",
      ariaLabel: 'projectTasks.sessionChip:{"tasks":"T-12 Add login"}',
    });
    expect(chips.get("b")).toEqual({
      label: "T-3 +1",
      title: "T-3 Fix build\nT-10 Docs",
      ariaLabel: 'projectTasks.sessionChip:{"tasks":"T-3 Fix build, T-10 Docs"}',
    });
    expect(chips.has("c")).toBe(false);
  });

  it("signs chip maps by content, not by order", () => {
    const one = buildTaskSessionChips([claim("a", "T-1", "A"), claim("b", "T-2", "B")], tr);
    const two = buildTaskSessionChips([claim("b", "T-2", "B"), claim("a", "T-1", "A")], tr);
    expect(taskSessionChipsSignature(one)).toBe(taskSessionChipsSignature(two));
    const renamed = buildTaskSessionChips([claim("a", "T-1", "A2"), claim("b", "T-2", "B")], tr);
    expect(taskSessionChipsSignature(renamed)).not.toBe(taskSessionChipsSignature(one));
  });
});

describe("groupTasksByStatus", () => {
  it("returns all six statuses in workflow order, empty ones included", () => {
    const groups = groupTasksByStatus([]);
    expect(groups.map((g) => g.status)).toEqual([
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "done",
      "canceled",
    ]);
    expect(groups.every((g) => g.tasks.length === 0)).toBe(true);
  });

  it("puts each task under its status", () => {
    const groups = groupTasksByStatus([
      task({ seq: 1, status: "done" }),
      task({ seq: 2, status: "backlog" }),
      task({ seq: 3, status: "done" }),
    ]);
    const byStatus = Object.fromEntries(
      groups.map((g) => [g.status, g.tasks.map((t) => t.key)]),
    );
    expect(byStatus.done).toEqual(["T-1", "T-3"]);
    expect(byStatus.backlog).toEqual(["T-2"]);
    expect(byStatus.todo).toEqual([]);
  });

  it("orders each status by key number", () => {
    const groups = groupTasksByStatus([task({ seq: 3 }), task({ seq: 1 }), task({ seq: 2 })]);
    const todo = groups.find((g) => g.status === "todo")!;
    expect(todo.tasks.map((t) => t.key)).toEqual(["T-1", "T-2", "T-3"]);
  });
});

describe("labels", () => {
  it("maps every status to an i18n key", () => {
    expect(TASK_STATUSES.map(taskStatusLabelKey)).toEqual([
      "projectTasks.status.backlog",
      "projectTasks.status.todo",
      "projectTasks.status.inProgress",
      "projectTasks.status.inReview",
      "projectTasks.status.done",
      "projectTasks.status.canceled",
    ]);
  });

  it("labels assignees, shortening session ids", () => {
    expect(taskAssigneeLabel({ kind: "none" }, tr)).toBe("projectTasks.assignee.none");
    expect(taskAssigneeLabel({ kind: "human" }, tr)).toBe("projectTasks.assignee.human");
    expect(
      taskAssigneeLabel({ kind: "session", sessionId: "0193f2aa-bbbb-cccc" }, tr),
    ).toBe('projectTasks.assignee.session:{"id":"0193f2aa"}');
  });
});

describe("isTasksChangeForProject", () => {
  it("matches on the store key, not the path spelling", () => {
    const event = { projectKey: "p-1", projectPath: "/repo", taskIds: ["a"] };
    expect(isTasksChangeForProject(event, "p-1")).toBe(true);
    expect(isTasksChangeForProject(event, "p-2")).toBe(false);
    expect(isTasksChangeForProject(event, null)).toBe(false);
  });
});

describe("taskErrorCode", () => {
  it("reads the host error code", () => {
    expect(
      taskErrorCode({ code: "version_conflict", id: "a", expected: 1, actual: 2 }),
    ).toBe("version_conflict");
    expect(taskErrorCode({ code: "not_found", id: "a" })).toBe("not_found");
    expect(taskErrorCode({ code: "already_claimed", id: "a", sessionId: "s" })).toBe(
      "already_claimed",
    );
    expect(taskErrorCode({ code: "not_ready", id: "a", message: "m" })).toBe("not_ready");
  });

  it("reads the task session start codes", () => {
    for (const code of ["no_git", "retry_later", "start_failed", "forbidden"]) {
      expect(taskErrorCode({ code, message: "m" })).toBe(code);
    }
  });

  it("treats anything else as unknown", () => {
    expect(taskErrorCode(new Error("boom"))).toBe("unknown");
    expect(taskErrorCode("Tauri required: tasks_list")).toBe("unknown");
    expect(taskErrorCode({ code: "weird" })).toBe("unknown");
  });
});
