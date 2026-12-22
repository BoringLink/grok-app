/**
 * @vitest-environment jsdom
 *
 * Tasks side tab driven through its visible controls; only the host transport is stubbed.
 */
import "@/test/jsdomStubs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectTask } from "@/lib/projectTasks";

const tasksList = vi.hoisted(() => vi.fn());
const tasksCreate = vi.hoisted(() => vi.fn());
const tasksUpdate = vi.hoisted(() => vi.fn());
const tasksDelete = vi.hoisted(() => vi.fn());
const tasksHistory = vi.hoisted(() => vi.fn());
const tasksAddBlocker = vi.hoisted(() => vi.fn());
const tasksRemoveBlocker = vi.hoisted(() => vi.fn());
const tasksSetParent = vi.hoisted(() => vi.fn());
const tasksSetContract = vi.hoisted(() => vi.fn());
const tasksCreateFix = vi.hoisted(() => vi.fn());
const tasksSoftClaims = vi.hoisted(() =>
  vi.fn(async (_path: string, _id: string): Promise<unknown[]> => []),
);
const tasksRelease = vi.hoisted(() => vi.fn());
const tasksStartSession = vi.hoisted(() => vi.fn());
const tasksAssignSession = vi.hoisted(() => vi.fn());
const tasksProjectSessions = vi.hoisted(() => vi.fn(async () => []));
const tasksOpenSession = vi.hoisted(() => vi.fn(async () => undefined));
const onTasksChanged = vi.hoisted(() => vi.fn(async () => () => {}));
const isDesktopHost = vi.hoisted(() => vi.fn(() => true));

vi.mock("@/lib/api", () => ({
  tasksStartSession,
  tasksAssignSession,
  tasksProjectSessions,
  tasksOpenSession,
  tasksList,
  tasksCreate,
  tasksUpdate,
  tasksDelete,
  tasksHistory,
  tasksAddBlocker,
  tasksRemoveBlocker,
  tasksSetParent,
  tasksSetContract,
  tasksCreateFix,
  tasksSoftClaims,
  tasksRelease,
  onTasksChanged,
  isDesktopHost,
}));

import { TasksTab } from "./TasksTab";

const PROJECT = "/Users/me/repo";

function task(seq: number, over: Partial<ProjectTask> = {}): ProjectTask {
  return {
    id: `id-${seq}`,
    key: `T-${seq}`,
    seq,
    title: `Task ${seq}`,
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
    ...over,
  };
}

function listing(tasks: ProjectTask[]) {
  return { projectKey: "p-1", projectPath: PROJECT, tasks };
}

beforeEach(() => {
  isDesktopHost.mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("TasksTab", () => {
  it("asks for a project when none is bound", () => {
    render(<TasksTab locale="en" projectPath={null} />);
    expect(screen.getByText("Open a project to track its tasks")).toBeTruthy();
    expect(tasksList).not.toHaveBeenCalled();
  });

  it("does not read a host-local store for SSH projects", () => {
    render(<TasksTab locale="en" projectPath="/srv/app" remote />);
    expect(screen.getByText("Tasks are not available for SSH remote projects yet.")).toBeTruthy();
    expect(tasksList).not.toHaveBeenCalled();
  });

  it("lists tasks under status sections with counts", async () => {
    tasksList.mockResolvedValue({
      projectKey: "p-1",
      projectPath: PROJECT,
      tasks: [
        task(1, { status: "in_progress", title: "Wire the store" }),
        task(2, { title: "Write docs" }),
        task(3, { status: "done", title: "Old work" }),
      ],
    });
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    await screen.findByText("Wire the store");
    const sections = screen
      .getAllByRole("button", { expanded: true })
      .concat(screen.getAllByRole("button", { expanded: false }))
      .map((b) => b.textContent);
    expect(sections).toContain("In Progress1");
    expect(sections).toContain("Todo1");
    expect(sections).toContain("Done1");
    expect(screen.getByText("Write docs")).toBeTruthy();
    // Done starts folded.
    expect(screen.queryByText("Old work")).toBeNull();
    const row = screen.getByText("Wire the store").closest("li")!;
    expect(within(row).getByText("T-1")).toBeTruthy();
    expect(within(row).queryByTitle("Urgent")).toBeNull();
    expect(within(row).getByRole("img", { name: "Unassigned" })).toBeTruthy();
  });

  it("adds a task on Enter", async () => {
    tasksList.mockResolvedValue({ projectKey: "p-1", projectPath: PROJECT, tasks: [] });
    tasksCreate.mockResolvedValue(task(1, { title: "Ship tasks" }));
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    const input = await screen.findByLabelText("New task title");
    await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
    fireEvent.change(input, { target: { value: "  Ship tasks " } });
    fireEvent.keyDown(input, { key: "Enter" });

    await screen.findByText("Ship tasks");
    expect(tasksCreate).toHaveBeenCalledWith(PROJECT, { title: "Ship tasks" });
    expect((input as HTMLInputElement).value).toBe("");
  });

  it("changes status from the row's status menu", async () => {
    tasksList.mockResolvedValue({ projectKey: "p-1", projectPath: PROJECT, tasks: [task(1)] });
    tasksUpdate.mockResolvedValue(task(1, { status: "in_review", version: 2 }));
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    fireEvent.click(await screen.findByRole("button", { name: "Change status of T-1" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /In Review/ }));

    await waitFor(() =>
      expect(tasksUpdate).toHaveBeenCalledWith(PROJECT, "id-1", 1, { status: "in_review" }),
    );
  });

  it("deletes only after the in-app confirm", async () => {
    tasksList.mockResolvedValue({ projectKey: "p-1", projectPath: PROJECT, tasks: [task(1)] });
    tasksDelete.mockResolvedValue(undefined);
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    fireEvent.click(await screen.findByRole("button", { name: "Task actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Delete/ }));
    expect(tasksDelete).not.toHaveBeenCalled();
    expect(screen.getByText("T-1 “Task 1” will be removed from this project. Its history is kept.")).toBeTruthy();

    fireEvent.click(screen.getByTestId("tasks-delete-confirm"));
    await waitFor(() => expect(tasksDelete).toHaveBeenCalledWith(PROJECT, "id-1", 1));
    await waitFor(() => expect(screen.queryByText("Task 1")).toBeNull());
  });

  it("shows the conflict notice when a stale edit is rejected", async () => {
    tasksList.mockResolvedValue({ projectKey: "p-1", projectPath: PROJECT, tasks: [task(1)] });
    tasksUpdate.mockRejectedValue({ code: "version_conflict", id: "id-1", expected: 1, actual: 2 });
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    fireEvent.click(await screen.findByRole("button", { name: "Change status of T-1" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /In Progress/ }));

    expect(
      (await screen.findByTestId("tasks-error")).textContent,
    ).toContain("This task was changed elsewhere.");
  });

  it("badges blocked tasks and chips children with their parent key", async () => {
    tasksList.mockResolvedValue(
      listing([
        task(1, { title: "Parent work" }),
        task(2, { title: "Child work", parentId: "id-1", blockedBy: ["id-3"], blocked: true }),
        task(3, { title: "Prerequisite", status: "in_progress" }),
      ]),
    );
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    const child = (await screen.findByText("Child work")).closest("li")!;
    expect(within(child).getByTestId("tasks-blocked-badge").textContent).toBe("Blocked");
    expect(within(child).getByTestId("tasks-blocked-badge").getAttribute("title")).toBe(
      "Blocked by T-3",
    );
    expect(within(child).getByTestId("tasks-parent-chip").textContent).toContain("T-1");
    const parent = screen.getByText("Parent work").closest("li")!;
    expect(within(parent).queryByTestId("tasks-blocked-badge")).toBeNull();
  });

  it("shows a flagged breakdown and opens its re-plan task", async () => {
    tasksList.mockResolvedValue(
      listing([
        task(1, {
          title: "Auth work",
          breakdownFlag: {
            reason: "OAuth2 replaces JWT",
            replanKey: "T-2",
            at: "2026-12-21T00:00:00.000Z",
          },
        }),
        task(2, { title: "Re-plan T-1" }),
      ]),
    );
    tasksHistory.mockResolvedValue([]);
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    const row = (await screen.findByText("Auth work")).closest("li")!;
    expect(within(row).getByTestId("tasks-breakdown-badge").textContent).toBe("Breakdown flagged");

    fireEvent.click(screen.getByRole("button", { name: "Open details of T-1" }));
    const banner = await screen.findByTestId("tasks-breakdown-flag");
    expect(banner.textContent).toContain("OAuth2 replaces JWT");
    fireEvent.click(within(banner).getByRole("button", { name: "Re-plan task T-2" }));
    expect(await screen.findByRole("button", { name: "Back to tasks" })).toBeTruthy();
    expect(screen.getByText("Re-plan T-1")).toBeTruthy();
  });

  it("opens a fix task for a landed task and links the two both ways", async () => {
    const fixed = task(1, { title: "Parser", status: "in_review", landState: "landed" });
    tasksList.mockResolvedValue(listing([fixed]));
    tasksHistory.mockResolvedValue([]);
    let resolveFix: (t: ProjectTask) => void = () => {};
    tasksCreateFix.mockReturnValue(new Promise<ProjectTask>((r) => (resolveFix = r)));
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    await screen.findByText("Parser");
    fireEvent.click(screen.getByRole("button", { name: "Open details of T-1" }));
    const section = await screen.findByTestId("tasks-detail-fixed-by");
    fireEvent.click(within(section).getByTestId("tasks-detail-open-fix"));
    const busy = within(section).getByTestId("tasks-detail-open-fix") as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    expect(busy.textContent).toBe("Opening fix task…");
    expect(tasksCreateFix).toHaveBeenCalledWith(PROJECT, "id-1");

    resolveFix(task(2, { title: "Fix T-1: Parser", fixes: "id-1" }));
    const fixes = await screen.findByTestId("tasks-detail-fixes");
    expect(screen.getByText("Fix T-1: Parser")).toBeTruthy();
    fireEvent.click(within(fixes).getByText("Parser"));
    const fixedBy = await screen.findByTestId("tasks-detail-fixed-by");
    expect(within(fixedBy).getByText("Fix T-1: Parser")).toBeTruthy();
  });

  it("offers a fix only for finished work and keeps the detail when the host refuses", async () => {
    tasksList.mockResolvedValue(
      listing([task(1, { title: "Open work" }), task(2, { title: "Landed work", status: "in_review", landState: "landed" })]),
    );
    tasksHistory.mockResolvedValue([]);
    tasksCreateFix.mockRejectedValue({ code: "invalid_input", message: "not done" });
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    await screen.findByText("Open work");
    fireEvent.click(screen.getByRole("button", { name: "Open details of T-1" }));
    await screen.findByRole("button", { name: "Back to tasks" });
    expect(screen.queryByTestId("tasks-detail-fixed-by")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to tasks" }));

    fireEvent.click(await screen.findByRole("button", { name: "Open details of T-2" }));
    const section = await screen.findByTestId("tasks-detail-fixed-by");
    fireEvent.click(within(section).getByTestId("tasks-detail-open-fix"));
    await waitFor(() =>
      expect((within(section).getByTestId("tasks-detail-open-fix") as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.queryByTestId("tasks-detail-fixes")).toBeNull();
    expect(screen.getByText("Landed work")).toBeTruthy();
  });

  it("badges land and cleanup states and opens the session of a kept worktree", async () => {
    const wt = { sessionId: "s-kept", branch: "t-2-spike", baseBranch: "main" };
    tasksList.mockResolvedValue(
      listing([
        task(1, { title: "Reviewed work", status: "in_review", landState: "landed" }),
        task(2, { title: "Dropped spike", status: "canceled", cleanup: "kept_worktree", worktree: wt }),
        task(3, {
          title: "Unlanded work",
          status: "done",
          worktree: { ...wt, sessionId: "s-3", branch: "t-3-work" },
        }),
      ]),
    );
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    const reviewed = (await screen.findByText("Reviewed work")).closest("li")!;
    expect(within(reviewed).getByTestId("tasks-badge-landed").textContent).toBe("Landed");
    fireEvent.click(screen.getByRole("button", { name: /^Done/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Canceled/ }));

    const unlanded = screen.getByText("Unlanded work").closest("li")!;
    const notLanded = within(unlanded).getByTestId("tasks-badge-not_landed");
    expect(notLanded.textContent).toBe("Not landed");
    expect(notLanded.getAttribute("title")).toContain("t-3-work");
    const dropped = screen.getByText("Dropped spike").closest("li")!;
    const kept = within(dropped).getByRole("button", { name: "Worktree kept" });
    expect(kept.getAttribute("title")).toBe(
      "Worktree kept — has unlanded commits. Click to open the session.",
    );
    fireEvent.click(kept);
    expect(tasksOpenSession).toHaveBeenCalledWith("s-kept");
  });

  it("adds a blocker from the row menu picker", async () => {
    tasksList.mockResolvedValue(listing([task(1), task(2, { title: "Other" })]));
    tasksAddBlocker.mockResolvedValue(
      task(1, { blockedBy: ["id-2"], blocked: true, version: 2 }),
    );
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    const row = (await screen.findByText("Task 1")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Task actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Add blocker/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /T-2\s+Other/ }));

    await waitFor(() => expect(tasksAddBlocker).toHaveBeenCalledWith(PROJECT, "id-1", 1, "id-2"));
    await waitFor(() =>
      expect(within(screen.getByText("Task 1").closest("li")!).getByText("Blocked")).toBeTruthy(),
    );
  });

  it("sets a parent and assigns to me from the row menu", async () => {
    tasksList.mockResolvedValue(listing([task(1), task(2, { title: "Epic" })]));
    tasksSetParent.mockResolvedValue(task(1, { parentId: "id-2", version: 2 }));
    tasksUpdate.mockResolvedValue(task(1, { assignee: { kind: "human" }, version: 2 }));
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    const row = (await screen.findByText("Task 1")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Task actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Set parent/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /T-2\s+Epic/ }));
    await waitFor(() => expect(tasksSetParent).toHaveBeenCalledWith(PROJECT, "id-1", 1, "id-2"));

    fireEvent.click(within(row).getByRole("button", { name: "Task actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Assign to me/ }));
    await waitFor(() =>
      expect(tasksUpdate).toHaveBeenCalledWith(PROJECT, "id-1", 2, {
        assignee: { kind: "human" },
      }),
    );
  });

  it("explains a rejected relation edit", async () => {
    tasksList.mockResolvedValue(listing([task(1), task(2)]));
    tasksAddBlocker.mockRejectedValue({ code: "invalid_input", message: "cycle" });
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    const row = (await screen.findByText("Task 1")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Task actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Add blocker/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /T-2/ }));

    expect((await screen.findByTestId("tasks-error")).textContent).toContain(
      "blockers cannot form a cycle",
    );
  });

  it("opens a task's detail with blockers, claim and history by actor", async () => {
    tasksList.mockResolvedValue(
      listing([
        task(1, {
          title: "Main",
          blockedBy: ["id-2"],
          blocked: true,
          claim: { sessionId: "abcdef12-3456", claimedAt: "2026-12-19T01:00:00.000Z", stale: true },
          assignee: { kind: "session", sessionId: "abcdef12-3456" },
        }),
        task(2, { title: "Before" }),
      ]),
    );
    tasksHistory.mockResolvedValue([
      {
        id: 1,
        taskId: "id-1",
        action: "created",
        actor: { kind: "user" },
        changes: [],
        at: "2026-12-19T00:00:00.000Z",
      },
      {
        id: 2,
        taskId: "id-1",
        action: "claimed",
        actor: { kind: "session", sessionId: "abcdef12-3456" },
        changes: [{ field: "claim", from: null, to: { sessionId: "abcdef12-3456" } }],
        at: "2026-12-19T01:00:00.000Z",
      },
    ]);
    tasksRemoveBlocker.mockResolvedValue(task(1, { title: "Main", version: 2 }));
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open details of T-1" }));
    const detail = await screen.findByTestId("tasks-detail");
    expect(within(detail).getByText("Main")).toBeTruthy();
    expect(within(within(detail).getByTestId("tasks-detail-claim")).getByText("Stale")).toBeTruthy();
    expect(within(detail).getByText("Before")).toBeTruthy();

    const history = await within(detail).findByTestId("tasks-history");
    const items = within(history).getAllByRole("listitem");
    // Newest first.
    expect(items[0]!.textContent).toContain("Session abcdef12");
    expect(items[0]!.textContent).toContain("Claimed by session abcdef12");
    expect(items[1]!.textContent).toContain("You");
    expect(items[1]!.textContent).toContain("Created the task");
    expect(tasksHistory).toHaveBeenCalledWith(PROJECT, "id-1");

    fireEvent.click(within(detail).getByRole("button", { name: "Remove blocker T-2" }));
    await waitFor(() =>
      expect(tasksRemoveBlocker).toHaveBeenCalledWith(PROJECT, "id-1", 1, "id-2"),
    );

    fireEvent.click(within(detail).getByRole("button", { name: "Back to tasks" }));
    expect(screen.queryByTestId("tasks-detail")).toBeNull();
  });

  it("shows the live soft claims of a task's session in its detail", async () => {
    tasksList.mockResolvedValue(listing([task(1, { title: "Routes" }), task(2)]));
    tasksHistory.mockResolvedValue([]);
    tasksSoftClaims.mockImplementation(async (_path, id) =>
      id === "id-1"
        ? [
            {
              task: "T-1",
              mine: false,
              files: ["src/api/routes.rs", "src/api/mod.rs"],
              note: "Splitting the routes",
              expiresAt: "2026-12-19T01:30:00.000Z",
            },
          ]
        : [],
    );
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open details of T-1" }));
    const claims = await screen.findByTestId("tasks-detail-soft-claims");
    expect(within(claims).getByText("Soft claims")).toBeTruthy();
    expect(within(claims).getByText("src/api/routes.rs, src/api/mod.rs")).toBeTruthy();
    expect(within(claims).getByText("Splitting the routes")).toBeTruthy();
    expect(within(claims).getByText(/^Until /)).toBeTruthy();
    expect(tasksSoftClaims).toHaveBeenCalledWith(PROJECT, "id-1");

    fireEvent.click(screen.getByRole("button", { name: "Back to tasks" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open details of T-2" }));
    await screen.findByTestId("tasks-detail");
    await waitFor(() => expect(tasksSoftClaims).toHaveBeenCalledWith(PROJECT, "id-2"));
    expect(screen.queryByTestId("tasks-detail-soft-claims")).toBeNull();
  });

  it("shows a blocker's contract, flags a session's change and edits it inline", async () => {
    const changed = {
      blockerId: "id-2",
      contract: "GET /notes returns JSON v2",
      changedAt: "2026-12-20T00:00:00.000Z",
    };
    tasksList.mockResolvedValue(
      listing([
        task(1, { title: "UI", blockedBy: ["id-2"], blocked: true, contracts: [changed] }),
        task(2, { title: "API", status: "in_progress" }),
      ]),
    );
    tasksHistory.mockResolvedValue([
      {
        id: 3,
        taskId: "id-1",
        action: "updated",
        actor: { kind: "session", sessionId: "abcdef12-3456" },
        changes: [
          {
            field: "contract",
            from: { blocker: "T-2", contract: "JSON v1" },
            to: { blocker: "T-2", contract: "GET /notes returns JSON v2", changed: true },
          },
        ],
        at: "2026-12-20T00:00:00.000Z",
      },
    ]);
    let resolveWrite: (t: ProjectTask) => void = () => {};
    tasksSetContract.mockReturnValue(new Promise<ProjectTask>((r) => (resolveWrite = r)));
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open details of T-1" }));
    const detail = await screen.findByTestId("tasks-detail");
    const shown = within(detail).getByTestId("tasks-contract");
    expect(shown.textContent).toContain("GET /notes returns JSON v2");
    expect(within(shown).getByText("Changed")).toBeTruthy();
    expect(
      await within(detail).findByText("Contract with T-2: GET /notes returns JSON v2"),
    ).toBeTruthy();

    fireEvent.click(within(shown).getByRole("button", { name: "Edit contract" }));
    const input = within(detail).getByRole("textbox", { name: "Contract with T-2" });
    expect((input as HTMLInputElement).value).toBe("GET /notes returns JSON v2");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(within(detail).queryByTestId("tasks-contract-editor")).toBeNull();

    fireEvent.click(within(detail).getByRole("button", { name: "Edit contract" }));
    const again = within(detail).getByRole("textbox", { name: "Contract with T-2" });
    fireEvent.change(again, { target: { value: "  JSON v2 with tags " } });
    fireEvent.click(within(detail).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(tasksSetContract).toHaveBeenCalledWith(PROJECT, "id-1", 1, "id-2", "JSON v2 with tags"),
    );
    expect((again as HTMLInputElement).disabled).toBe(true);

    resolveWrite(
      task(1, {
        title: "UI",
        blockedBy: ["id-2"],
        blocked: true,
        version: 2,
        contracts: [{ blockerId: "id-2", contract: "JSON v2 with tags", changedAt: null }],
      }),
    );
    await waitFor(() => expect(within(detail).queryByTestId("tasks-contract-editor")).toBeNull());
    const saved = within(detail).getByTestId("tasks-contract");
    expect(saved.textContent).toContain("JSON v2 with tags");
    expect(within(saved).queryByText("Changed")).toBeNull();
  });

  it("offers to add a contract on a blocker without one and keeps the editor when the write fails", async () => {
    tasksList.mockResolvedValue(
      listing([
        task(1, { title: "UI", blockedBy: ["id-2"], blocked: true }),
        task(2, { title: "API" }),
      ]),
    );
    tasksHistory.mockResolvedValue([]);
    tasksSetContract.mockRejectedValue({ code: "invalid_input", message: "no edge" });
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open details of T-1" }));
    const detail = await screen.findByTestId("tasks-detail");
    expect(within(detail).queryByTestId("tasks-contract")).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "Add contract" }));
    const input = within(detail).getByRole("textbox", { name: "Contract with T-2" });
    // Saving the unchanged blank closes without a write.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(tasksSetContract).not.toHaveBeenCalled();
    expect(within(detail).queryByTestId("tasks-contract-editor")).toBeNull();

    fireEvent.click(within(detail).getByRole("button", { name: "Add contract" }));
    fireEvent.change(within(detail).getByRole("textbox", { name: "Contract with T-2" }), {
      target: { value: "Returns JSON" },
    });
    fireEvent.keyDown(within(detail).getByRole("textbox", { name: "Contract with T-2" }), {
      key: "Enter",
    });
    await waitFor(() =>
      expect(tasksSetContract).toHaveBeenCalledWith(PROJECT, "id-1", 1, "id-2", "Returns JSON"),
    );
    // A failed write keeps the editor open with the typed text.
    await waitFor(() =>
      expect(
        (within(detail).getByRole("textbox", { name: "Contract with T-2" }) as HTMLInputElement)
          .disabled,
      ).toBe(false),
    );
    expect(
      (within(detail).getByRole("textbox", { name: "Contract with T-2" }) as HTMLInputElement).value,
    ).toBe("Returns JSON");
  });
});

describe("TasksTab task sessions", () => {
  const claimed = (over: Partial<ProjectTask> = {}) =>
    task(1, {
      status: "in_progress",
      assignee: { kind: "session", sessionId: "s-new" },
      claim: { sessionId: "s-new", claimedAt: "2026-12-19T01:00:00.000Z", stale: false },
      version: 2,
      ...over,
    });

  it("starts a session from the row menu with a busy state", async () => {
    tasksList.mockResolvedValue(listing([task(1)]));
    let finish!: (value: unknown) => void;
    tasksStartSession.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    const row = (await screen.findByText("Task 1")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Task actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Start session$/ }));
    expect(tasksStartSession).toHaveBeenCalledWith(PROJECT, "id-1");

    fireEvent.click(within(row).getByRole("button", { name: "Task actions" }));
    const busy = await screen.findByRole("menuitem", { name: /Starting session…/ });
    expect(busy.getAttribute("aria-disabled") ?? String((busy as HTMLButtonElement).disabled)).toBe(
      "true",
    );
    fireEvent.keyDown(document, { key: "Escape" });

    finish({
      task: claimed(),
      sessionId: "s-new",
      worktreePath: "/w/t-1-task-1",
      branch: "t-1-task-1",
      baseBranch: "main",
      queued: false,
    });
    await waitFor(() =>
      expect(
        within(screen.getByText("Task 1").closest("li")!).getByRole("img", {
          name: "Session s-new",
        }),
      ).toBeTruthy(),
    );
  });

  it("explains a refused start with the localized error", async () => {
    tasksList.mockResolvedValue(listing([task(1)]));
    tasksStartSession.mockRejectedValue({ code: "retry_later", message: "pool full" });
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    fireEvent.click(await screen.findByRole("button", { name: "Task actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Start session$/ }));

    expect((await screen.findByTestId("tasks-error")).textContent).toContain(
      "No agent process is free right now.",
    );
  });

  it("assigns the task to a session picked from the project's sessions", async () => {
    tasksList.mockResolvedValue(listing([task(1)]));
    tasksProjectSessions.mockResolvedValue([
      { id: "s-1", title: "Refactor auth", worktreeBranch: null, updatedAt: "2026-12-19T02:00:00Z" },
    ] as never);
    tasksAssignSession.mockResolvedValue({ task: claimed(), sessionId: "s-1", queued: true });
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    fireEvent.click(await screen.findByRole("button", { name: "Task actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Assign to session…/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Refactor auth/ }));

    await waitFor(() =>
      expect(tasksAssignSession).toHaveBeenCalledWith(PROJECT, "id-1", "s-1"),
    );
  });

  it("says so when the project has no session to assign", async () => {
    tasksList.mockResolvedValue(listing([task(1)]));
    tasksProjectSessions.mockResolvedValue([]);
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    fireEvent.click(await screen.findByRole("button", { name: "Task actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Assign to session…/ }));
    expect(await screen.findByText("No open sessions in this project")).toBeTruthy();
  });

  it("does not offer a start for blocked, human or live-claimed tasks", async () => {
    tasksList.mockResolvedValue(
      listing([
        task(1, { title: "Blocked one", blocked: true, blockedBy: ["id-3"] }),
        task(2, { title: "Mine", assignee: { kind: "human" } }),
        claimed({ id: "id-4", key: "T-4", seq: 4, title: "Running" }),
        task(3, { title: "Prereq", status: "in_progress" }),
      ]),
    );
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    for (const title of ["Blocked one", "Mine", "Running"]) {
      const row = (await screen.findByText(title)).closest("li")!;
      fireEvent.click(within(row).getByRole("button", { name: "Task actions" }));
      await screen.findByRole("menuitem", { name: /Rename/ });
      expect(screen.queryByRole("menuitem", { name: /^Start session$/ })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: /Assign to session…/ })).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menuitem", { name: /Rename/ })).toBeNull());
    }
  });

  it("starts from the detail view and opens the claiming session's chat", async () => {
    tasksList.mockResolvedValue(listing([task(1)]));
    tasksHistory.mockResolvedValue([]);
    tasksStartSession.mockResolvedValue({
      task: claimed(),
      sessionId: "s-new",
      worktreePath: "/w/t-1-task-1",
      branch: "t-1-task-1",
      baseBranch: "main",
      queued: false,
    });
    tasksProjectSessions.mockResolvedValue([
      { id: "s-new", title: "T-1 Task 1", worktreeBranch: "t-1-task-1", updatedAt: "2026-12-19T02:00:00Z" },
    ] as never);
    render(<TasksTab locale="en" projectPath={PROJECT} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open details of T-1" }));
    const detail = await screen.findByTestId("tasks-detail");
    fireEvent.click(within(detail).getByTestId("tasks-detail-start-session"));
    await waitFor(() => expect(tasksStartSession).toHaveBeenCalledWith(PROJECT, "id-1"));

    const open = await within(detail).findByTestId("tasks-detail-open-session");
    await waitFor(() => expect(open.textContent).toContain("T-1 Task 1"));
    expect(within(detail).queryByTestId("tasks-detail-start-session")).toBeNull();
    fireEvent.click(open);
    expect(tasksOpenSession).toHaveBeenCalledWith("s-new");
  });
});
