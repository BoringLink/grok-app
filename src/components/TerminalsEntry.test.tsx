// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";
import {
  applyAgentBackgroundTask,
  resetAgentBackgroundTaskStoreForTests,
  type AgentBackgroundTask,
} from "@/lib/agentBackgroundTaskStore";
import { TerminalsEntry } from "./TerminalsEntry";

afterEach(() => {
  cleanup();
  resetAgentBackgroundTaskStoreForTests();
});

const SESSION_A = "session-a";
const SESSION_B = "session-b";

function startTask(taskId: string, sessionId: string, command: string, cwd: string) {
  applyAgentBackgroundTask({
    taskId,
    sessionId,
    phase: "started",
    command,
    cwd,
    description: null,
    startedAt: 1000,
  });
}

function renderEntry(
  currentSessionId = SESSION_A,
  handlers: Partial<{
    onOpenTask: (task: AgentBackgroundTask) => void;
    onTerminateTask: (task: AgentBackgroundTask) => void;
    onTerminateAllTasks: (tasks: AgentBackgroundTask[]) => void;
  }> = {},
) {
  const onOpenTask = handlers.onOpenTask ?? vi.fn();
  const onTerminateTask = handlers.onTerminateTask ?? vi.fn();
  const onTerminateAllTasks = handlers.onTerminateAllTasks ?? vi.fn();
  render(
    <TerminalsEntry
      locale="en"
      currentSessionId={currentSessionId}
      sessions={[
        { id: SESSION_A, title: "Alpha chat" },
        { id: SESSION_B, title: "Beta chat" },
      ]}
      onOpenTask={onOpenTask}
      onTerminateTask={onTerminateTask}
      onTerminateAllTasks={onTerminateAllTasks}
    />,
  );
  return { onOpenTask, onTerminateTask, onTerminateAllTasks };
}

describe("TerminalsEntry", () => {
  it("stays out of the header when the agent has no background task", () => {
    startTask("task-a", SESSION_A, "pnpm dev", "/work/alpha");
    applyAgentBackgroundTask({ taskId: "task-a", phase: "completed" });
    const { container } = render(
      <TerminalsEntry
        locale="en"
        currentSessionId={SESSION_A}
        sessions={[]}
        onOpenTask={vi.fn()}
        onTerminateTask={vi.fn()}
        onTerminateAllTasks={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("lists agent background commands across sessions with owner and cwd", () => {
    startTask("task-a", SESSION_A, "pnpm dev", "/work/alpha");
    startTask("task-b", SESSION_B, "vite --port 3000", "/work/beta/server");
    renderEntry();

    expect(screen.getByTestId("terminals-badge").textContent).toBe("2");
    expect(screen.getByTestId("terminals-entry").getAttribute("aria-label")).toBe(
      "Running terminals · 2 running",
    );

    fireEvent.click(screen.getByTestId("terminals-entry"));
    const rowA = screen.getByTestId("terminals-row-task-a");
    expect(rowA.textContent).toContain("alpha");
    expect(rowA.textContent).toContain("Alpha chat");
    expect(rowA.textContent).toContain("pnpm dev");

    const rowB = screen.getByTestId("terminals-row-task-b");
    expect(rowB.textContent).toContain("server");
    expect(rowB.textContent).toContain("Beta chat");
    expect(rowB.textContent).toContain("vite --port 3000");
    expect(rowB.textContent).toContain("Running");
  });

  it("opens the owning chat for the clicked task and closes the bubble", async () => {
    startTask("task-a", SESSION_A, "pnpm dev", "/work/alpha");
    const { onOpenTask } = renderEntry();

    fireEvent.click(screen.getByTestId("terminals-entry"));
    fireEvent.click(screen.getByTestId("terminals-row-task-a"));

    expect(onOpenTask).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "task-a", sessionId: SESSION_A }),
    );
    await waitFor(() => expect(screen.queryByTestId("terminals-menu")).toBeNull());
  });

  it("terminates one task and all tasks", () => {
    startTask("task-a", SESSION_A, "pnpm dev", "/work/alpha");
    startTask("task-b", SESSION_B, "sleep 300", "/work/beta");
    const { onTerminateTask, onTerminateAllTasks } = renderEntry();

    fireEvent.click(screen.getByTestId("terminals-entry"));
    fireEvent.click(screen.getByTestId("terminals-terminate-task-a"));
    expect(onTerminateTask).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "task-a" }),
    );

    fireEvent.click(screen.getByTestId("terminals-terminate-all"));
    expect(onTerminateAllTasks).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ taskId: "task-a" }),
        expect.objectContaining({ taskId: "task-b" }),
      ]),
    );
  });

  it("drops a task once the host reports it completed", async () => {
    startTask("task-a", SESSION_A, "pnpm dev", "/work/alpha");
    renderEntry();
    expect(screen.getByTestId("terminals-badge").textContent).toBe("1");

    applyAgentBackgroundTask({ taskId: "task-a", phase: "completed" });
    await waitFor(() =>
      expect(screen.queryByTestId("terminals-entry")).toBeNull(),
    );
  });
});
