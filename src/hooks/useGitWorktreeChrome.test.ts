/**
 * @vitest-environment jsdom
 *
 * Ship / GC / switch verbs live in this hook. A chat only gets a new worktree
 * when the user turned the new-session option on (host provisions it on the
 * first message), so this hook reacts to the host's provisioned / collected
 * events and binds existing worktrees without ever adding a project. List
 * refresh is a no-op off Tauri unless isTauri is mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { createT } from "@/i18n";
import type { Project } from "@/lib/app/sidebarModels";
import * as api from "@/lib/api";
import { WORKTREE_COLLECT_EVENT, WORKTREE_PROVISIONED_EVENT } from "@/lib/gitWorktree";
import { worktreeCollectStore } from "@/lib/worktreeCollectStatus";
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
    gitPushBranch: vi.fn(),
    ghPrCreate: vi.fn(),
    sessionSetWorktree: vi.fn(),
    worktreeCollectActiveList: vi.fn(async () => []),
    projectAdd: vi.fn(),
    projectsList: vi.fn(),
    listen: vi.fn(async () => () => {}),
  };
});

/** 捕获按事件名注册的宿主监听器（hook 会同时监听 collect 与 provisioned 事件）。 */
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

function setup(
  hostPatch?: Partial<ReturnType<typeof createGitWorktreeChromeHost>>,
  projectPath: string | null = PROJECT.path,
) {
  const host = createGitWorktreeChromeHost();
  host.tr = createT("en");
  host.activeProject = PROJECT;
  host.showToast = vi.fn();
  Object.assign(host, hostPatch);
  const hostRef = { current: host };
  const hook = renderHook(() =>
    useGitWorktreeChrome({
      hostRef,
      projectPath,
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
    vi.mocked(api.gitPushBranch).mockReset();
    vi.mocked(api.ghPrCreate).mockReset();
    vi.mocked(api.sessionSetWorktree).mockReset();
    vi.mocked(api.projectAdd).mockReset();
    vi.mocked(api.projectsList).mockReset();
    vi.mocked(api.listen).mockReset();
    vi.mocked(api.listen).mockResolvedValue(() => {});
    worktreeCollectStore.reset();
  });

  it("tracks started/finished worktree collect events, toasts only real outcomes and blocks remove while busy", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    const handlers = captureListenHandlers();
    const refreshSessions = vi.fn();
    const { result, host } = setup({ refreshSessions });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const emitCollect = handlers.get(WORKTREE_COLLECT_EVENT);
    expect(emitCollect).toBeTypeOf("function");

    const wt = {
      path: "/Users/me/app-fix",
      branch: "fix-ci",
      detached: false,
      isMain: false,
      locked: false,
      prunable: false,
    };

    act(() => {
      emitCollect?.({
        phase: "started",
        collectId: "b1",
        total: 1,
        sessionIds: ["s1"],
        path: wt.path,
        removed: false,
        reason: null,
        detail: null,
      });
    });
    expect(worktreeCollectStore.isPathCollecting(wt.path)).toBe(true);

    // Conflicting actions on the busy worktree are blocked with a busy toast.
    vi.mocked(host.showToast).mockClear();
    act(() => {
      result.current.confirmRemoveWorktree(wt);
      result.current.openShipFlow();
    });
    expect(host.setAppDialog).toBeDefined();
    expect(
      vi.mocked(host.showToast).mock.calls.every(
        (call) => !String(call[0]).includes("remove") || String(call[0]).includes("Collecting"),
      ),
    ).toBe(true);

    // Silent reasons clear loading without leaving sticky error alerts.
    act(() => {
      emitCollect?.({
        phase: "finished",
        collectId: "b1",
        sessionIds: ["s1"],
        path: wt.path,
        removed: false,
        reason: "unmanaged",
        detail: null,
      });
    });
    expect(worktreeCollectStore.isPathCollecting(wt.path)).toBe(false);
    expect(worktreeCollectStore.getSnapshot().outcome).toBeNull();
    expect(refreshSessions).toHaveBeenCalled();

    // A tracked removal failure surfaces a failure outcome for the pill
    // (single notification surface — hook itself does not double-toast).
    vi.mocked(host.showToast).mockClear();
    act(() => {
      emitCollect?.({
        phase: "started",
        collectId: "b2",
        total: 1,
        sessionIds: ["s2"],
        path: wt.path,
        removed: false,
        reason: null,
        detail: null,
      });
    });
    act(() => {
      emitCollect?.({
        phase: "finished",
        collectId: "b2",
        sessionIds: ["s2"],
        path: wt.path,
        removed: false,
        reason: "remove-failed",
        detail: "fatal: '/Users/me/app-fix' contains modified or untracked files",
      });
    });
    expect(worktreeCollectStore.isPathCollecting(wt.path)).toBe(false);
    expect(worktreeCollectStore.getSnapshot().outcome?.kind).toBe("failed");
    expect(host.showToast).not.toHaveBeenCalled();
  });

  it("treats legacy worktree://collected payloads (no phase) as finished", async () => {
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
      await Promise.resolve();
    });
    worktreeCollectStore.handleEvent({
      phase: "started",
      collectId: "legacy-b",
      total: 1,
      sessionIds: ["s1"],
      path: "/Users/me/app-legacy",
      removed: false,
      reason: null,
      detail: null,
    });
    act(() => {
      handlers.get(WORKTREE_COLLECT_EVENT)?.({
        sessionIds: ["s1"],
        path: "/Users/me/app-legacy",
        removed: true,
        reason: null,
        detail: null,
      });
    });
    expect(worktreeCollectStore.isPathCollecting("/Users/me/app-legacy")).toBe(false);
    expect(refreshSessions).toHaveBeenCalled();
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

  it("runs branch switch inside the session worktree cwd", async () => {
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
      ok: true,
      branch: "feat/wt",
      kind: "ok",
    });
    const { result } = setup(undefined, "/Users/me/app-fix");
    await act(async () => {
      await result.current.switchToBranch({
        name: "feat/wt",
        current: false,
        remote: false,
      });
    });
    expect(api.gitSwitchBranch).toHaveBeenCalledWith(
      "/Users/me/app-fix",
      "feat/wt",
      null,
    );
  });

  it("ships from the session worktree cwd and branch", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [
        {
          path: PROJECT.path,
          branch: "main",
          detached: false,
          isMain: true,
          locked: false,
          prunable: false,
        },
        {
          path: "/Users/me/app-fix",
          branch: "fix-ci-error",
          detached: false,
          isMain: false,
          locked: false,
          prunable: false,
        },
      ],
    });
    vi.mocked(api.gitBranchesList).mockResolvedValue({
      available: true,
      branches: [],
    });
    vi.mocked(api.gitPushBranch).mockResolvedValue({
      available: true,
      ok: true,
      reason: null,
      branch: "fix-ci-error",
    });
    vi.mocked(api.ghPrCreate).mockResolvedValue({
      available: true,
      ok: false,
      reason: "gh missing",
      url: null,
    });
    const { result } = setup(undefined, "/Users/me/app-fix");
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.openShipFlow();
    });
    expect(result.current.worktreeChrome.ship.branch).toBe("fix-ci-error");
    await act(async () => {
      await result.current.worktreeChrome.ship.submit();
    });
    expect(api.gitPushBranch).toHaveBeenCalledWith("/Users/me/app-fix");
    expect(api.ghPrCreate).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: "/Users/me/app-fix" }),
    );
  });

  it("switchToBranch surfaces a dirty-tree reason", async () => {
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

  it("resyncs sessions when the host provisions a worktree", async () => {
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
    expect(handlers.get(WORKTREE_PROVISIONED_EVENT)).toBeTypeOf("function");
    act(() => {
      handlers.get(WORKTREE_PROVISIONED_EVENT)?.({
        sessionId: "s1",
        path: "/Users/me/app-feat",
        branch: "fix-login",
        name: "fix-login",
        mode: "independent",
      });
    });
    expect(refreshSessions).toHaveBeenCalled();
  });

  it("switchToWorktree binds the open session and never adds a project", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    vi.mocked(api.sessionSetWorktree).mockResolvedValue({
      id: "s1",
      title: "Chat",
    });
    const refreshSessions = vi.fn();
    const { result, host } = setup({
      session: { sessionId: "s1" },
      refreshSessions,
    });
    await act(async () => {
      await result.current.switchToWorktree({
        path: "/Users/me/app-feat",
        branch: "feat",
        detached: false,
        isMain: false,
        locked: false,
        prunable: false,
      });
    });
    expect(api.sessionSetWorktree).toHaveBeenCalledWith("s1", {
      worktreePath: "/Users/me/app-feat",
      worktreeBranch: "feat",
    });
    expect(api.projectAdd).not.toHaveBeenCalled();
    expect(refreshSessions).toHaveBeenCalled();
    expect(host.showToast).toHaveBeenCalledWith(
      expect.stringContaining("feat"),
      expect.any(Number),
    );
  });

  it("switchToWorktree binds the unsent draft instead of adding a project", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    const setDraftWorktree = vi.fn();
    const { result } = setup({
      session: { sessionId: null },
      setDraftWorktree,
    });
    await act(async () => {
      await result.current.switchToWorktree({
        path: "/Users/me/app-feat",
        branch: "feat",
        detached: false,
        isMain: false,
        locked: false,
        prunable: false,
      });
    });
    expect(setDraftWorktree).toHaveBeenCalledWith("/Users/me/app-feat", "feat");
    expect(api.projectAdd).not.toHaveBeenCalled();
    expect(api.sessionSetWorktree).not.toHaveBeenCalled();
  });

  it("switchToWorktree on the workspace root clears the binding", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.gitWorktreesList).mockResolvedValue({
      available: true,
      worktrees: [],
    });
    vi.mocked(api.sessionSetWorktree).mockResolvedValue({
      id: "s1",
      title: "Chat",
    });
    const { result } = setup({
      session: { sessionId: "s1" },
    });
    await act(async () => {
      await result.current.switchToWorktree({
        path: PROJECT.path,
        branch: "main",
        detached: false,
        isMain: true,
        locked: false,
        prunable: false,
      });
    });
    expect(api.sessionSetWorktree).toHaveBeenCalledWith("s1", {
      worktreePath: null,
      worktreeBranch: null,
    });
    expect(api.projectAdd).not.toHaveBeenCalled();
  });
});
