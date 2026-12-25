/**
 * @vitest-environment jsdom
 * Env jump("local") in WorkbenchMain opens the Files tree at the effective
 * workspace path (local or remote cwd) instead of keeping a stale file path.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  isDesktopHost: vi.fn(() => true),
  sessionEnvGet: vi.fn(async () => ({ sessionId: "s1", vars: [] })),
  sshListHosts: vi.fn(async () => ({
    hosts: [],
    configPath: "/u/.ssh/config",
    configExists: true,
    sshFound: true,
  })),
  gitStatus: vi.fn(async () => ({ available: true, branch: "main", files: [] })),
  openExternalUrl: vi.fn(),
}));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  isTauri: apiMock.isTauri,
  isDesktopHost: apiMock.isDesktopHost,
  sessionEnvGet: apiMock.sessionEnvGet,
  sshListHosts: apiMock.sshListHosts,
  gitStatus: apiMock.gitStatus,
  openExternalUrl: apiMock.openExternalUrl,
  gitPrList: vi.fn(async () => ({ available: false, ghFound: false, reason: "no gh", prs: [] })),
  prMonitorState: vi.fn(async () => ({ sessionId: "s1", watches: [] })),
  onPrMonitorState: vi.fn(async () => () => undefined),
}));

import { WorkbenchMain } from "./WorkbenchMain";
import { createT } from "@/i18n";
import { openSideTab } from "@/lib/sideWorkbench";


function renderMain(over?: Partial<Parameters<typeof WorkbenchMain>[0]>) {
  const tr = createT("en");
  const setSideWorkbench = vi.fn();
  const props: Parameters<typeof WorkbenchMain>[0] = {
    tr,
    children: null,
    locale: "en",
    layout: { sidebarCollapsed: false, asideCollapsed: true },
    phoneLayout: false,
    dragZone: null,
    sidePaneCoversMain: false,
    toast: null,
    dragRegion: "false",
    titlebarMax: { onDoubleClick: vi.fn(), onMouseDown: vi.fn() },
    mainPane: "chat",
    sessions: [],
    session: { sessionId: "s1", title: "Chat" },
    activeProject: null,
    messages: [],
    openPhoneDrawer: vi.fn(),
    closePhoneDrawer: vi.fn(),
    openSidebarPane: vi.fn(),
    closeSidebarPane: vi.fn(),
    sidebarToggleUnread: false,
    openSessionMenu: vi.fn(),
    onOpenPhoneAccount: vi.fn(),
    mirrorLinkOk: false,
    mirrorHostLabel: null,
    effectiveProjectPath: "/srv/current",
    sideIsGitProject: false,
    sessionChangesSummary: null,
    gitDirtySummary: null,
    sideWorkbench: openSideTab(
      {
        tabs: [],
        activeId: null,
        treeVisible: false,
        expanded: false,
      },
      "file",
      { path: "/srv/other/old.ts" },
    ),
    setSideWorkbench,
    openAsidePane: vi.fn(),
    showToast: vi.fn(),
    onOpenSession: vi.fn(),
    computerBridge: null,
    ...over,
  };
  return { props, setSideWorkbench };
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(cleanup);

describe("WorkbenchMain Env files jump", () => {
  it("opens Files at the effective workspace path rather than a stale file tab path", async () => {
    const { props, setSideWorkbench } = renderMain();
    render(<WorkbenchMain {...props}>{null}</WorkbenchMain>);
    fireEvent.click(screen.getByTestId("env-info-button"));
    await screen.findByTestId("env-local-open-files");
    fireEvent.click(screen.getByTestId("env-local-open-files"));

    expect(setSideWorkbench).toHaveBeenCalled();
    const updater = setSideWorkbench.mock.calls.at(-1)?.[0];
    const nextState = typeof updater === "function" ? updater(props.sideWorkbench) : updater;
    expect(nextState.treeVisible).toBe(true);
    const active = nextState.tabs.find(
      (t: { id: string }) => t.id === nextState.activeId,
    ) as { kind: string; path?: string };
    expect(active.kind).toBe("file");
    expect(active.path).toBe("/srv/current");
    expect(props.openAsidePane).toHaveBeenCalled();
  });
});
