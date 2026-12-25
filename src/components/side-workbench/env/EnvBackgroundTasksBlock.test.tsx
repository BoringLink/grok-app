/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";
import {
  applyAgentBackgroundTask,
  resetAgentBackgroundTaskStoreForTests,
  type AgentBackgroundTask,
} from "@/lib/agentBackgroundTaskStore";
import { EnvBackgroundTasksBlock } from "./EnvBackgroundTasksBlock";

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

function renderBlock(
  currentSessionId = SESSION_A,
  handlers: Partial<{
    onOpenTask: (task: AgentBackgroundTask) => void;
    onTerminateTask: (task: AgentBackgroundTask) => void;
    onTerminateAllTasks: (tasks: AgentBackgroundTask[]) => void;
    onNavigate: () => void;
  }> = {},
) {
  const onOpenTask = handlers.onOpenTask ?? vi.fn();
  const onTerminateTask = handlers.onTerminateTask ?? vi.fn();
  const onTerminateAllTasks = handlers.onTerminateAllTasks ?? vi.fn();
  const onNavigate = handlers.onNavigate ?? vi.fn();
  render(
    <EnvBackgroundTasksBlock
      locale="en"
      currentSessionId={currentSessionId}
      sessions={[
        { id: SESSION_A, title: "Alpha chat" },
        { id: SESSION_B, title: "Beta chat" },
      ]}
      onOpenTask={onOpenTask}
      onTerminateTask={onTerminateTask}
      onTerminateAllTasks={onTerminateAllTasks}
      onNavigate={onNavigate}
    />,
  );
  return { onOpenTask, onTerminateTask, onTerminateAllTasks, onNavigate };
}

describe("EnvBackgroundTasksBlock", () => {
  it("stays out of the environment panel when the agent has no background task", () => {
    startTask("task-a", SESSION_A, "pnpm dev", "/work/alpha");
    applyAgentBackgroundTask({ taskId: "task-a", phase: "completed" });
    const { container } = render(
      <EnvBackgroundTasksBlock
        locale="en"
        currentSessionId={SESSION_A}
        sessions={[]}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("lists agent background commands across sessions with owner and cwd", () => {
    startTask("task-a", SESSION_A, "pnpm dev", "/work/alpha");
    startTask("task-b", SESSION_B, "vite --port 3000", "/work/beta/server");
    renderBlock();

    expect(screen.getByTestId("env-block-background-tasks")).toBeTruthy();
    expect(screen.getByTestId("env-background-tasks-count").textContent).toBe("2");

    const rowA = screen.getByTestId("env-task-row-task-a");
    expect(rowA.textContent).toContain("alpha");
    expect(rowA.textContent).toContain("Alpha chat");
    expect(rowA.textContent).toContain("pnpm dev");

    const rowB = screen.getByTestId("env-task-row-task-b");
    expect(rowB.textContent).toContain("server");
    expect(rowB.textContent).toContain("Beta chat");
    expect(rowB.textContent).toContain("vite --port 3000");
    expect(rowB.textContent).toContain("Running");
  });

  it("opens the owning chat for the clicked task and lets the panel navigate", () => {
    startTask("task-a", SESSION_A, "pnpm dev", "/work/alpha");
    const { onOpenTask, onNavigate } = renderBlock();

    fireEvent.click(screen.getByTestId("env-task-row-task-a"));

    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onOpenTask).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "task-a", sessionId: SESSION_A }),
    );
  });

  it("terminates one task and all tasks", () => {
    startTask("task-a", SESSION_A, "pnpm dev", "/work/alpha");
    startTask("task-b", SESSION_B, "sleep 300", "/work/beta");
    const { onTerminateTask, onTerminateAllTasks } = renderBlock();

    fireEvent.click(screen.getByTestId("env-task-terminate-task-a"));
    expect(onTerminateTask).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "task-a" }),
    );

    fireEvent.click(screen.getByTestId("env-task-terminate-all"));
    expect(onTerminateAllTasks).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ taskId: "task-a" }),
        expect.objectContaining({ taskId: "task-b" }),
      ]),
    );
  });

  it("drops a task once the host reports it completed", async () => {
    startTask("task-a", SESSION_A, "pnpm dev", "/work/alpha");
    renderBlock();
    expect(screen.getByTestId("env-background-tasks-count").textContent).toBe("1");

    applyAgentBackgroundTask({ taskId: "task-a", phase: "completed" });
    await waitFor(() =>
      expect(screen.queryByTestId("env-block-background-tasks")).toBeNull(),
    );
  });
});
