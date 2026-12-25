/** @vitest-environment jsdom */
import "@/test/jsdomStubs";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  isDesktopHost: vi.fn(() => true),
  sessionEnvGet: vi.fn(),
  openExternalUrl: vi.fn(),
  sshListHosts: vi.fn(),
  sshListDir: vi.fn(),
  gitStatus: vi.fn(),
  projectAddSsh: vi.fn(),
  projectAdd: vi.fn(),
  projectTrust: vi.fn(),
  projectsList: vi.fn(),
  sessionsList: vi.fn(),
  sessionMoveToProject: vi.fn(),
  pickDirectory: vi.fn(),
}));

vi.mock("@/lib/api", () => apiMock);

import type { Project, SessionRow } from "@/lib/app/sidebarModels";
import type { EnvComputerHostBridge } from "./EnvInfoButton";
import type { AppDialog } from "@/lib/app/appDialogTypes";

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
  apiMock.isDesktopHost.mockReturnValue(true);
  apiMock.sessionEnvGet.mockResolvedValue({
    sessionId: "s1",
    vars: [
      { key: "TEST_API_KEY", value: "sk-test" },
      { key: "TEST_BASE_URL", value: "https://test.example" },
    ],
  });
  apiMock.sshListHosts.mockResolvedValue({
    hosts: [{ alias: "devbox", hostname: "10.0.0.2", user: "soren", port: 2222 }],
    configPath: "/Users/soren/.ssh/config",
    configExists: true,
    sshFound: true,
  });
  apiMock.sshListDir.mockResolvedValue({
    ok: true,
    alias: "devbox",
    path: "/home/soren",
    entries: [{ name: "src", isDir: true }],
  });
  apiMock.gitStatus.mockResolvedValue({ available: false, files: [], branch: null });
  apiMock.projectsList.mockResolvedValue([]);
  apiMock.sessionsList.mockResolvedValue([]);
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

describe("EnvInfoButton Local / SSH computer selector", () => {
  function makeBridge(over: Partial<EnvComputerHostBridge> = {}) {
    let dialog: AppDialog = null;
    const setAppDialog = vi.fn((d: AppDialog) => {
      dialog = d;
    });
    const sessions: SessionRow[] = [
      {
        id: "s1",
        title: "Chat alpha",
        projectId: "proj-local",
        updatedAt: "2026-12-25T00:00:00Z",
      },
    ];
    const setSessions = vi.fn();
    const setActiveProject = vi.fn();
    const resetLiveAfterMove = vi.fn();
    const bridge: EnvComputerHostBridge = {
      sessionId: "s1",
      activeProject: {
        id: "proj-local",
        name: "grok-app",
        path: "/repo/grok-app",
        trusted: true,
        pathOk: true,
      } as Project,
      sessions,
      setSessions,
      setActiveProject,
      setExpandedProjects: vi.fn(),
      setAppDialog,
      showToast: vi.fn(),
      refreshSessions: vi.fn(async () => {}),
      refreshProjects: vi.fn(async () => {}),
      resetLiveAfterMove,
      ...over,
    };
    return {
      bridge,
      getDialog: () => dialog,
      setAppDialog,
      setSessions,
      setActiveProject,
      resetLiveAfterMove,
    };
  }

  async function openComputerMenuInMounted() {
    fireEvent.click(screen.getByTestId("env-info-button"));
    await screen.findByTestId("env-info-menu");
    fireEvent.click(screen.getByTestId("env-row-local"));
    return screen.findByTestId("env-computer-menu");
  }

  async function openComputerMenu(props?: Parameters<typeof EnvInfoButton>[0]) {
    render(props ? <EnvInfoButton {...props} /> : <EnvInfoButton locale="en" />);
    return openComputerMenuInMounted();
  }

  it("lists Local plus SSH aliases from ssh_list_hosts with user/hostname/port metadata", async () => {
    await openComputerMenu();
    expect(await screen.findByTestId("env-computer-option-ssh-devbox")).toBeTruthy();
    expect(screen.getByTestId("env-computer-option-ssh-devbox").textContent).toContain(
      "soren · 10.0.0.2 · :2222",
    );
    expect(apiMock.sshListHosts).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("env-computer-option-local").className).toContain(
      "is-active",
    );
  });

  it("shows loading, empty (missing config) and settings link states", async () => {
    let resolveList!: (v: unknown) => void;
    apiMock.sshListHosts.mockImplementation(
      () => new Promise((resolve) => { resolveList = resolve; }),
    );
    await openComputerMenu();
    expect(screen.getByTestId("env-computer-loading")).toBeTruthy();

    resolveList({
      hosts: [],
      configPath: "",
      configExists: false,
      sshFound: true,
    });
    expect(await screen.findByTestId("env-computer-empty")).toBeTruthy();
    fireEvent.click(screen.getByTestId("env-computer-open-ssh-settings"));
    expect(window.location.hash).toBe("#/settings/runtime/ssh");
  });

  it("shows empty (pattern-only aliases), SSH binary missing, and non-Tauri states", async () => {
    apiMock.sshListHosts.mockResolvedValueOnce({
      hosts: [],
      configPath: "/home/u/.ssh/config",
      configExists: true,
      sshFound: true,
    });
    render(<EnvInfoButton locale="en" />);
    await openComputerMenuInMounted();
    expect((await screen.findByTestId("env-computer-empty")).textContent).toContain(
      "Host *",
    );

    cleanup();
    apiMock.sshListHosts.mockResolvedValueOnce({
      hosts: [],
      configPath: "/home/u/.ssh/config",
      configExists: true,
      sshFound: false,
    });
    render(<EnvInfoButton locale="en" />);
    await openComputerMenuInMounted();
    expect((await screen.findByTestId("env-computer-empty")).textContent).toContain(
      "OpenSSH client",
    );

    cleanup();
    apiMock.isDesktopHost.mockReturnValue(false);
    render(<EnvInfoButton locale="en" />);
    await openComputerMenuInMounted();
    expect(screen.getByTestId("env-computer-desktop-only")).toBeTruthy();
    expect(apiMock.sshListHosts).toHaveBeenCalledTimes(2);
  });

  it("shows host list failure with a working retry", async () => {
    apiMock.sshListHosts.mockRejectedValueOnce(new Error("boom io"));
    await openComputerMenu();
    expect((await screen.findByTestId("env-computer-error")).textContent).toContain(
      "boom io",
    );
    fireEvent.click(screen.getByTestId("env-computer-retry"));
    expect(await screen.findByTestId("env-computer-option-ssh-devbox")).toBeTruthy();
    expect(apiMock.sshListHosts).toHaveBeenCalledTimes(2);
  });

  it("shows SSH remote context cleanly without local git branch, PR list or push", async () => {
    apiMock.gitStatus.mockResolvedValue({
      available: true,
      branch: "LOCAL_ONLY",
      files: [{ path: "a.ts" }],
    });
    const { bridge } = makeBridge({
      activeProject: {
        id: "proj-ssh",
        name: "devbox:api",
        path: "/srv/api",
        trusted: true,
        pathOk: true,
        sshAlias: "devbox",
      } as Project,
    });
    render(
      <EnvInfoButton
        locale="en"
        projectPath="/srv/api"
        projectName="devbox:api"
        sshAlias="devbox"
        isGitProject
        computerBridge={bridge}
      />,
    );
    fireEvent.click(screen.getByTestId("env-info-button"));
    await screen.findByTestId("env-info-menu");

    expect(screen.getByTestId("env-local-name").textContent).toBe("Remote devbox");
    expect(screen.getByTestId("env-local-name").getAttribute("title")).toBe(
      "devbox:/srv/api",
    );
    expect((screen.getByTestId("env-row-branch") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByTestId("env-row-push") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByTestId("env-row-changes") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.queryByTestId("env-changes-delta")).toBeNull();
    expect((await screen.findByTestId("env-pr-remote")).textContent).toContain(
      "devbox",
    );
    expect(screen.queryByTestId("env-pr-refresh")).toBeNull();
    expect(apiMock.gitStatus).not.toHaveBeenCalled();
    expect(screen.getByTestId("env-vars-remote")).toBeTruthy();
  });

  it("opens the remote path picker and switches an existing chat after trust + move confirmation", async () => {
    const remoteProject = {
      id: "proj-remote",
      name: "devbox:src",
      path: "/home/soren/src",
      trusted: false,
      pathOk: true,
      sshAlias: "devbox",
    } as Project;
    apiMock.projectAddSsh.mockResolvedValue(remoteProject);
    apiMock.projectTrust.mockResolvedValue({ ...remoteProject, trusted: true });
    apiMock.sessionMoveToProject.mockResolvedValue({ id: "s1", projectId: "proj-remote" });
    const { bridge, getDialog, setActiveProject, resetLiveAfterMove } = makeBridge();

    render(
      <EnvInfoButton
        locale="en"
        projectPath="/repo/grok-app"
        projectName="grok-app"
        computerBridge={bridge}
      />,
    );
    await openComputerMenuInMounted();
    fireEvent.click(await screen.findByTestId("env-computer-option-ssh-devbox"));

    // Path picker modal opens and browses the remote home directory.
    expect(await screen.findByDisplayValue("/home/soren")).toBeTruthy();
    await waitFor(() => expect(apiMock.sshListDir).toHaveBeenCalledWith("devbox", null));

    // Trigger Open button in SshPathPickerModal footer.
    const openButtons = screen.getAllByRole("button", { name: "Open" });
    fireEvent.click(openButtons[openButtons.length - 1]!);

    await waitFor(() =>
      expect(apiMock.projectAddSsh).toHaveBeenCalledWith("devbox", "/home/soren", false),
    );
    const firstDialog = getDialog();
    if (!firstDialog || firstDialog.kind !== "confirm") {
      throw new Error("expected a confirm dialog for untrusted project");
    }
    // Trust confirmation first (project untrusted).
    await firstDialog.onConfirm();
    await waitFor(() => expect(apiMock.sessionMoveToProject).toHaveBeenCalledWith("s1", "proj-remote"));
    expect(apiMock.projectTrust).toHaveBeenCalledWith("proj-remote");
    expect(setActiveProject).toHaveBeenCalledWith(expect.objectContaining({ id: "proj-remote" }));
    expect(resetLiveAfterMove).toHaveBeenCalledWith("s1");
    expect(bridge.showToast).toHaveBeenCalled();
  });

  it("surfaces switch failures via toast when projectAddSsh fails", async () => {
    apiMock.projectAddSsh.mockRejectedValue(new Error("permission denied"));
    const { bridge } = makeBridge();
    render(<EnvInfoButton locale="en" projectPath="/repo/grok-app" computerBridge={bridge} />);
    await openComputerMenuInMounted();
    fireEvent.click(await screen.findByTestId("env-computer-option-ssh-devbox"));
    await screen.findByDisplayValue("/home/soren");
    const openButtons = screen.getAllByRole("button", { name: "Open" });
    fireEvent.click(openButtons[openButtons.length - 1]!);
    expect(bridge.setAppDialog).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(bridge.showToast).toHaveBeenCalledWith(
        expect.stringContaining("permission denied"),
        expect.any(Number),
      ),
    );
  });

  it("shows an inline error when browsing a remote folder fails", async () => {
    apiMock.sshListDir.mockRejectedValueOnce(new Error("ssh: connect timed out"));
    render(<EnvInfoButton locale="en" projectPath="/repo/grok-app" computerBridge={makeBridge().bridge} />);
    await openComputerMenuInMounted();
    fireEvent.click(await screen.findByTestId("env-computer-option-ssh-devbox"));
    expect((await screen.findByTestId("ssh-path-browse-error")).textContent).toContain(
      "ssh: connect timed out",
    );
  });
});
