import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyAgentBackgroundTask,
  getAgentBackgroundTasksRevision,
  listAgentBackgroundTasks,
  removeAgentBackgroundTask,
  resetAgentBackgroundTaskStoreForTests,
  subscribeAgentBackgroundTasks,
} from "./agentBackgroundTaskStore";

beforeEach(() => {
  resetAgentBackgroundTaskStoreForTests();
});

describe("agentBackgroundTaskStore", () => {
  it("tracks started agent tasks and removes them on completion", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeAgentBackgroundTasks(listener);
    const before = getAgentBackgroundTasksRevision();

    applyAgentBackgroundTask({
      sessionId: "session-a",
      taskId: "task-1",
      phase: "started",
      command: "pnpm dev",
      cwd: "/work/app",
      startedAt: 1234,
    });
    expect(listAgentBackgroundTasks()).toEqual([
      {
        taskId: "task-1",
        sessionId: "session-a",
        toolCallId: null,
        command: "pnpm dev",
        cwd: "/work/app",
        description: null,
        startedAt: 1234,
      },
    ]);
    expect(getAgentBackgroundTasksRevision()).toBeGreaterThan(before);
    expect(listener).toHaveBeenCalledTimes(1);

    applyAgentBackgroundTask({ taskId: "task-1", phase: "completed" });
    expect(listAgentBackgroundTasks()).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("ignores malformed payloads and unknown phases", () => {
    const before = getAgentBackgroundTasksRevision();
    applyAgentBackgroundTask(null);
    applyAgentBackgroundTask({ phase: "started", taskId: "" });
    applyAgentBackgroundTask({ sessionId: "s", taskId: "t", phase: "weird" });
    expect(listAgentBackgroundTasks()).toEqual([]);
    expect(getAgentBackgroundTasksRevision()).toBe(before);
  });

  it("removes a task locally after the kill RPC succeeds", () => {
    applyAgentBackgroundTask({
      sessionId: "session-a",
      taskId: "task-1",
      phase: "started",
      command: "sleep 300",
    });
    removeAgentBackgroundTask("task-1");
    expect(listAgentBackgroundTasks()).toEqual([]);
    const rev = getAgentBackgroundTasksRevision();
    removeAgentBackgroundTask("task-1");
    expect(getAgentBackgroundTasksRevision()).toBe(rev);
  });
});
