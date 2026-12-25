/** @vitest-environment jsdom */
import "@/test/jsdomStubs";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  sessionEnvGet: vi.fn(),
  openExternalUrl: vi.fn(),
}));

vi.mock("@/lib/api", () => apiMock);

import { EnvInfoButton } from "./EnvInfoButton";
import { subagentStore } from "@/lib/subagentStore";
import { subscribeSubagentViewerRequests } from "@/lib/subagentViewerRequest";
import {
  applyAgentBackgroundTask,
  resetAgentBackgroundTaskStoreForTests,
} from "@/lib/agentBackgroundTaskStore";

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.isTauri.mockReturnValue(true);
  apiMock.sessionEnvGet.mockResolvedValue({
    sessionId: "s1",
    vars: [
      { key: "TEST_API_KEY", value: "sk-test" },
      { key: "TEST_BASE_URL", value: "https://test.example" },
    ],
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  subagentStore.resetForTests();
  resetAgentBackgroundTaskStoreForTests();
});

describe("EnvInfoButton active-env indicator", () => {
  it("shows the saved agent environment variable count on the chrome entry", async () => {
    render(<EnvInfoButton locale="en" sessionId="s1" />);
    const badge = await screen.findByTestId("env-active-badge");
    expect(badge.textContent).toBe("2");
    const button = screen.getByTestId("env-info-button");
    expect(button.getAttribute("data-active-env")).toBe("2");
    expect(button.getAttribute("aria-label")).toContain("2");
    expect(button.getAttribute("aria-label")).toContain("agent environment");
  });

  it("hides the badge without a session and for SSH projects", async () => {
    const view = render(<EnvInfoButton locale="en" sessionId={null} />);
    expect(screen.queryByTestId("env-active-badge")).toBeNull();
    expect(apiMock.sessionEnvGet).not.toHaveBeenCalled();

    view.rerender(<EnvInfoButton locale="en" sessionId="s1" sshAlias="host" />);
    await waitFor(() => expect(screen.queryByTestId("env-active-badge")).toBeNull());
    expect(apiMock.sessionEnvGet).not.toHaveBeenCalled();

    view.rerender(
      <EnvInfoButton locale="en" sessionId="s1" acpServerAddr="127.0.0.1:8799" />,
    );
    await waitFor(() => expect(screen.queryByTestId("env-active-badge")).toBeNull());
    expect(apiMock.sessionEnvGet).not.toHaveBeenCalled();
  });

  it("clears the badge when the session switches to an empty one", async () => {
    const view = render(<EnvInfoButton locale="en" sessionId="s1" />);
    await screen.findByTestId("env-active-badge");
    apiMock.sessionEnvGet.mockResolvedValue({ sessionId: "s2", vars: [] });
    view.rerender(<EnvInfoButton locale="en" sessionId="s2" />);
    await waitFor(() => expect(screen.queryByTestId("env-active-badge")).toBeNull());
  });

  it("renders subagents and running terminals as environment blocks", async () => {
    subagentStore.apply({
      sessionId: "s1",
      phase: "spawned",
      subagentId: "child-1",
      description: "delegated work",
    });
    applyAgentBackgroundTask({
      taskId: "task-a",
      sessionId: "s1",
      phase: "started",
      command: "pnpm dev",
      cwd: "/work/alpha",
      description: null,
      startedAt: 1000,
    });
    const requests: Array<{ sessionId: string; childId: string }> = [];
    const unsubscribe = subscribeSubagentViewerRequests("s1", (request) =>
      requests.push(request),
    );
    const onOpenTask = vi.fn();
    render(
      <EnvInfoButton
        locale="en"
        sessionId="s1"
        sessions={[{ id: "s1", title: "Alpha chat" }]}
        onOpenBackgroundTask={onOpenTask}
      />,
    );

    fireEvent.click(screen.getByTestId("env-info-button"));
    await screen.findByTestId("env-info-menu");
    expect(screen.getByTestId("env-block-subagents")).toBeTruthy();
    expect(screen.getByTestId("env-block-background-tasks")).toBeTruthy();
    expect(screen.getByTestId("env-background-tasks-count").textContent).toBe("1");
    // The environment panel carries no terminal block; the terminal entry
    // lives in the Side Workbench chrome.
    expect(screen.queryByTestId("env-block-terminal")).toBeNull();

    fireEvent.click(screen.getByTestId("env-subagent-row-child-1"));
    expect(requests).toEqual([{ sessionId: "s1", childId: "child-1" }]);

    fireEvent.click(screen.getByTestId("env-info-button"));
    await screen.findByTestId("env-info-menu");
    fireEvent.click(screen.getByTestId("env-task-row-task-a"));
    expect(onOpenTask).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "task-a" }),
    );
    unsubscribe();
  });
});
