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
const onTasksChanged = vi.hoisted(() => vi.fn(async () => () => {}));
const isDesktopHost = vi.hoisted(() => vi.fn(() => true));

vi.mock("@/lib/api", () => ({
  tasksList,
  tasksCreate,
  tasksUpdate,
  tasksDelete,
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
    priority: 0,
    assignee: { kind: "none" },
    source: "local",
    externalId: null,
    createdBy: { kind: "user" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    version: 1,
    ...over,
  };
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
        task(1, { status: "in_progress", title: "Wire the store", priority: 1 }),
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
    expect(within(row).getByTitle("Urgent")).toBeTruthy();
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

    fireEvent.click(await screen.findByRole("button", { name: "Change priority of T-1" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /High/ }));

    expect(
      (await screen.findByTestId("tasks-error")).textContent,
    ).toContain("This task was changed elsewhere.");
  });
});
