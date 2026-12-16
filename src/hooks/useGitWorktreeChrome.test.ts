/**
 * @vitest-environment jsdom
 *
 * Create / ship / GC verbs live in this hook. Host only supplies project bind
 * and session open. List refresh is a no-op off Tauri unless isTauri is mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { createT } from "@/i18n";
import type { Project } from "@/lib/app/sidebarModels";
import * as api from "@/lib/api";
import { WORKTREE_BRANCH_EVENT, WORKTREE_COLLECT_EVENT } from "@/lib/gitWorktree";
import {
  createGitWorktreeChromeHost,
  useGitWorktreeChrome,
} from "./useGitWorktreeChrome";

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    isTauri: vi.fn(() => false),
    gitWorktreeGc: vi.fn(),
    gitWorktreesList: vi.fn(),
    gitBranchesList: vi.fn(),
    gitSwitchBranch: vi.fn(),
    sessionSetWorktree: vi.fn(),
    gitWorktreeAdd: vi.fn(),
    gitWorktreeCreateMode: vi.fn(),
    projectAdd: vi.fn(),
    projectsList: vi.fn(),
    projectTrust: vi.fn(),
    sessionCreate: vi.fn(),
    listen: vi.fn(async () => () => {}),
  };
});

/** 捕获按事件名注册的宿主监听器（hook 会同时监听 collect 与 branch 事件）。 */
function captureListenHandlers() {
  const handlers = new Map<string, (ev: unknown) => void>();
  vi.mocked(api.listen).mockImplementation(async (event, h) => {
    handlers.set(String(event), h as (ev: unknown) => void);
    return () => {};
  });
  return handlers;
}

const PROJECT: Project = {
  id: "p1",
  name: "app",
  path: "/Users/me/app",
  trusted: true,
  pathOk: true,
};

function setup(hostPatch?: Partial<ReturnType<typeof createGitWorktreeChromeHost>>) {
  const host = createGitWorktreeChromeHost();
  host.tr = createT("en");
  host.activeProject = PROJECT;
  host.showToast = vi.fn();
  Object.assign(host, hostPatch);
  const hostRef = { current: host };
  const hook = renderHook(() =>
    useGitWorktreeChrome({
      hostRef,
      projectPath: host.activeProject?.path ?? null,
    }),
  );
  return { ...hook, host };
}

describe("useGitWorktreeChrome", () => {
  beforeEach(() => {
    vi.mocked(api.isTauri).mockReturnValue(false);
    vi.mocked(api.gitWorktreeGc).mockReset();
    vi.mocked(api.gitWorktreesList).mockReset();
    vi.mocked(api.gitBranchesList).mockReset();
    vi.mocked(api.gitSwitchBranch).mockReset();
    vi.mocked(api.sessionSetWorktree).mockReset();
    vi.mocked(api.gitWorktreeAdd).mockReset();
    vi.mocked(api.gitWorktreeCreateMode).mockReset();
    vi.mocked(api.gitWorktreeCreateMode).mockResolvedValue({
      mode: "shared",
      layout: "cli",
      cliFound: true,
    });
    vi.mocked(api.projectAdd).mockReset();
    vi.mocked(api.projectsList).mockReset();
    vi.mocked(api.projectTrust).mockReset();
    vi.mocked(api.sessionCreate).mockReset();
    vi.mocked(api.listen).mockReset();
    vi.mocked(api.listen).mockResolvedValue(() => {});
  });

  it("openCreate resets the form and exposes the host-resolved mode", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    const { result } = setup();
    await act(async () => {
      result.current.openWorktreeCreate();
    });
    expect(result.current.worktreeChrome.create.open).toBe(true);
    expect(result.current.worktreeChrome.create.name).toBe("");
    expect(result.current.worktreeChrome.create.mode).toEqual({
      mode: "shared",
      layout: "cli",
      cliFound: true,
    });
    // Shared mode: the CLI decides the path, so there is no client preview.
    act(() => {
      result.current.worktreeChrome.create.setName("feat-x");
    });
    expect(result.current.worktreeChrome.create.previewPath).toBeNull();
  });

  it("independent mode previews the sibling path beside the main checkout", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    vi.mocked(api.gitWorktreeCreateMode).mockResolvedValue({
      mode: "independent",
      layout: "sibling",
      cliFound: true,
    });
    const { result } = setup();
    await act(async () => {
      result.current.openWorktreeCreate();
    });
    act(() => {
      result.current.worktreeChrome.create.setName("feat-x");
    });
    expect(result.current.worktreeChrome.create.previewPath).toBe(
      "/Users/me/app-feat-x",
    );
  });

  it("shared mode without a Grok Build CLI refuses to create", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreeCreateMode).mockResolvedValue({
      mode: "shared",
      layout: "cli",
      cliFound: false,
    });
    const { result } = setup();
    await act(async () => {
      result.current.openWorktreeCreate();
      result.current.worktreeChrome.create.setName("feat-x");
    });
    await act(async () => {
      await result.current.worktreeChrome.create.submit();
    });
    expect(api.gitWorktreeAdd).not.toHaveBeenCalled();
    expect(result.current.worktreeChrome.create.error).toMatch(/CLI/);
    expect(result.current.worktreeChrome.create.open).toBe(true);
  });

  it("openShipFlow toasts when no project is bound", () => {
    const { result, host } = setup({ activeProject: null });
    act(() => {
      result.current.openShipFlow();
    });
    expect(result.current.worktreeChrome.ship.open).toBe(false);
    expect(host.showToast).toHaveBeenCalled();
  });

  it("closeShip is a no-op while ship is closed", () => {
    const { result } = setup();
    act(() => {
      result.current.worktreeChrome.ship.close();
    });
    expect(result.current.worktreeChrome.ship.open).toBe(false);
  });

  it("submit GC runs non-dry-run prune then closes", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreeGc).mockResolvedValue({
      dryRun: false,
      prunedCount: 2,
      prunable: [],
      output: "",
    });
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    vi.mocked(api.gitBranchesList).mockResolvedValue({
      available: true,
      branches: [],
    });
    const { result, host } = setup();
    act(() => {
      result.current.openWorktreeGc();
      result.current.worktreeChrome.gc.setForce(true);
    });
    await act(async () => {
      await result.current.worktreeChrome.gc.submit();
    });
    expect(api.gitWorktreeGc).toHaveBeenCalledWith({
      projectPath: PROJECT.path,
      dryRun: false,
      force: true,
    });
    expect(host.showToast).toHaveBeenCalled();
    expect(result.current.worktreeChrome.gc.open).toBe(false);
  });

  it("switchToBranch runs git switch then toasts", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    vi.mocked(api.gitBranchesList).mockResolvedValue({
      available: true,
      branches: [
        { name: "main", current: true, remote: false },
        { name: "feat/x", current: false, remote: false },
      ],
    });
    vi.mocked(api.gitSwitchBranch).mockResolvedValue({
      available: true,
      ok: true,
      branch: "feat/x",
      kind: "ok",
    });
    const { result, host } = setup();
    await act(async () => {
      await result.current.switchToBranch({
        name: "feat/x",
        current: false,
        remote: false,
      });
    });
    expect(api.gitSwitchBranch).toHaveBeenCalledWith(
      PROJECT.path,
      "feat/x",
      null,
    );
    expect(host.showToast).toHaveBeenCalledWith(
      expect.stringContaining("feat/x"),
      expect.any(Number),
    );
  });

  it("switchToBranch toasts a classified dirty failure", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    vi.mocked(api.gitBranchesList).mockResolvedValue({
      available: true,
      branches: [],
    });
    vi.mocked(api.gitSwitchBranch).mockResolvedValue({
      available: true,
      ok: false,
      branch: "feat/x",
      kind: "dirty",
      reason: "local changes",
    });
    const { result, host } = setup();
    await act(async () => {
      await result.current.switchToBranch({
        name: "feat/x",
        current: false,
        remote: false,
      });
    });
    expect(host.showToast).toHaveBeenCalledWith(
      expect.stringMatching(/feat\/x/),
      expect.any(Number),
    );
    const msg = String(vi.mocked(host.showToast).mock.calls.at(-1)?.[0]);
    expect(msg.toLowerCase()).toMatch(/commit|stash|overwritten/);
  });
  it("create opens a new chat bound to the new worktree", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreeAdd).mockResolvedValue({
      path: "/Users/me/.grok/worktrees/app/feat-x",
      name: "feat-x",
      branch: "feat-x",
      startPoint: null,
    });
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    vi.mocked(api.gitBranchesList).mockResolvedValue({
      available: true,
      branches: [],
    });
    vi.mocked(api.projectAdd).mockResolvedValue({
      id: "p2",
      name: "feat-x",
      path: "/Users/me/.grok/worktrees/app/feat-x",
      trusted: true,
      pathOk: true,
    });
    vi.mocked(api.projectsList).mockResolvedValue([
      {
        id: "p2",
        name: "feat-x",
        path: "/Users/me/.grok/worktrees/app/feat-x",
        trusted: true,
        pathOk: true,
      },
    ]);
    vi.mocked(api.sessionCreate).mockResolvedValue({ id: "s1", title: "New chat" });
    const openSession = vi.fn();
    const refreshSessions = vi.fn();
    const { result, host } = setup({
      openSession,
      refreshSessions,
      setAppDialog: vi.fn(),
    });
    await act(async () => {
      result.current.openWorktreeCreate();
      result.current.worktreeChrome.create.setName("feat-x");
    });
    await act(async () => {
      await result.current.worktreeChrome.create.submit();
    });
    // The user never picks a location: only path, name and start point.
    expect(api.gitWorktreeAdd).toHaveBeenCalledWith(
      PROJECT.path,
      "feat-x",
      null,
    );
    expect(api.sessionCreate).toHaveBeenCalledWith("p2", expect.any(String));
    expect(api.sessionSetWorktree).toHaveBeenCalledWith("s1", {
      worktreePath: "/Users/me/.grok/worktrees/app/feat-x",
      worktreeBranch: "feat-x",
    });
    expect(openSession).toHaveBeenCalledTimes(1);
    const [row, project] = openSession.mock.calls[0];
    expect(row.id).toBe("s1");
    expect(row.worktreePath).toBe("/Users/me/.grok/worktrees/app/feat-x");
    expect(row.isWorktreeSession).toBe(true);
    expect(project.id).toBe("p2");
    expect(result.current.worktreeChrome.create.open).toBe(false);
    expect(host.setAppDialog).not.toHaveBeenCalled();
  });

  it("untrusted worktree project asks for trust before opening the chat", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreeAdd).mockResolvedValue({
      path: "/Users/me/.grok/worktrees/app/feat-y",
      name: "feat-y",
      branch: "feat-y",
      startPoint: null,
    });
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    vi.mocked(api.gitBranchesList).mockResolvedValue({
      available: true,
      branches: [],
    });
    const untrusted = {
      id: "p3",
      name: "feat-y",
      path: "/Users/me/.grok/worktrees/app/feat-y",
      trusted: false,
      pathOk: true,
    };
    vi.mocked(api.projectAdd).mockResolvedValue(untrusted);
    vi.mocked(api.projectsList).mockResolvedValue([untrusted]);
    vi.mocked(api.projectTrust).mockResolvedValue({ ...untrusted, trusted: true });
    vi.mocked(api.sessionCreate).mockResolvedValue({ id: "s2", title: "New chat" });
    const openSession = vi.fn();
    const { result, host } = setup({ openSession, setAppDialog: vi.fn() });
    await act(async () => {
      result.current.openWorktreeCreate();
      result.current.worktreeChrome.create.setName("feat-y");
    });
    await act(async () => {
      await result.current.worktreeChrome.create.submit();
    });
    expect(api.sessionCreate).not.toHaveBeenCalled();
    expect(openSession).not.toHaveBeenCalled();
    const dialog = vi.mocked(host.setAppDialog).mock.calls.at(-1)?.[0];
    expect(dialog?.kind).toBe("confirm");
    if (dialog?.kind !== "confirm") throw new Error("expected confirm dialog");
    // Declining trust keeps the worktree and says so.
    act(() => {
      dialog.onDismiss?.();
    });
    expect(host.showToast).toHaveBeenCalledWith(
      expect.stringContaining("/Users/me/.grok/worktrees/app/feat-y"),
      expect.any(Number),
    );
    await act(async () => {
      await dialog.onConfirm();
    });
    expect(api.projectTrust).toHaveBeenCalledWith("p3");
    expect(api.sessionCreate).toHaveBeenCalledWith("p3", expect.any(String));
    expect(openSession).toHaveBeenCalledTimes(1);
  });

  it("reports a collected worktree from the host event", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    const handlers = captureListenHandlers();
    const refreshSessions = vi.fn();
    const { host } = setup({ refreshSessions });
    await act(async () => {
      await Promise.resolve();
    });
    expect(handlers.get(WORKTREE_COLLECT_EVENT)).toBeTypeOf("function");
    act(() => {
      handlers.get(WORKTREE_COLLECT_EVENT)?.({
        sessionIds: ["s1"],
        path: "/Users/me/.grok/worktrees/app/feat-x",
        removed: true,
        reason: null,
        detail: null,
      });
    });
    expect(host.showToast).toHaveBeenCalledWith(
      expect.stringContaining("/Users/me/.grok/worktrees/app/feat-x"),
      expect.any(Number),
    );
    expect(refreshSessions).toHaveBeenCalled();
  });

  it("reports a kept worktree when safe remove fails", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    const handlers = captureListenHandlers();
    const { host } = setup();
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      handlers.get(WORKTREE_COLLECT_EVENT)?.({
        sessionIds: ["s1"],
        path: "/wt/feat-x",
        removed: false,
        reason: "remove-failed",
        detail: "contains modified or untracked files",
      });
    });
    const msg = String(vi.mocked(host.showToast).mock.calls.at(-1)?.[0]);
    expect(msg).toContain("/wt/feat-x");
    expect(msg).toContain("modified or untracked");
  });
  it("binds a detached worktree without inventing a branch", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreeAdd).mockResolvedValue({
      path: "/Users/me/.grok/worktrees/app/feat-z",
      name: "feat-z",
      branch: null,
      startPoint: null,
    });
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    vi.mocked(api.gitBranchesList).mockResolvedValue({
      available: true,
      branches: [],
    });
    const project = {
      id: "p9",
      name: "feat-z",
      path: "/Users/me/.grok/worktrees/app/feat-z",
      trusted: true,
      pathOk: true,
    };
    vi.mocked(api.projectAdd).mockResolvedValue(project);
    vi.mocked(api.projectsList).mockResolvedValue([project]);
    vi.mocked(api.sessionCreate).mockResolvedValue({ id: "s9", title: "New chat" });
    const { result } = setup({ openSession: vi.fn(), setAppDialog: vi.fn() });
    await act(async () => {
      result.current.openWorktreeCreate();
      result.current.worktreeChrome.create.setName("feat-z");
    });
    await act(async () => {
      await result.current.worktreeChrome.create.submit();
    });
    expect(api.sessionSetWorktree).toHaveBeenCalledWith("s9", {
      worktreePath: "/Users/me/.grok/worktrees/app/feat-z",
      worktreeBranch: null,
    });
  });

  it("resyncs sessions when the host names the worktree branch", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    const handlers = captureListenHandlers();
    const refreshSessions = vi.fn();
    setup({ refreshSessions });
    await act(async () => {
      await Promise.resolve();
    });
    expect(handlers.get(WORKTREE_BRANCH_EVENT)).toBeTypeOf("function");
    act(() => {
      handlers.get(WORKTREE_BRANCH_EVENT)?.({
        sessionId: "s1",
        path: "/Users/me/app-feat",
        branch: "fix-login",
        outcome: "created",
        detail: null,
      });
    });
    expect(refreshSessions).toHaveBeenCalled();
  });
});
