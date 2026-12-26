// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_CLOSE_TAB_OR_WINDOW_EVENT } from "@/lib/confirmQuit";
import {
  getTerminalDockState,
  resetTerminalDockStoreForTests,
} from "@/lib/terminalDockStore";
import { useTerminalDock } from "@/hooks/useTerminalDock";
import type { SideWorkbenchState } from "@/lib/sideWorkbench";

const { listeners, windowClose } = vi.hoisted(() => ({
  listeners: new Map<string, (payload?: unknown) => void>(),
  windowClose: vi.fn(async () => undefined),
}));

vi.mock("@/lib/api", () => ({
  isTauri: () => true,
  gitStatus: vi.fn(async () => ({ available: false })),
  sideBrowserReportActive: vi.fn(async () => undefined),
  listen: vi.fn(async (event: string, handler: (payload?: unknown) => void) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  }),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ close: windowClose }),
}));

import {
  createSideWorkbenchChromeHost,
  useSideWorkbenchChrome,
  type SideWorkbenchChromeHost,
} from "./useSideWorkbenchChrome";

function Harness({
  hostRef,
  onState,
  onCloseRequest,
}: {
  hostRef: { current: SideWorkbenchChromeHost };
  onState?: (s: SideWorkbenchState) => void;
  onCloseRequest?: (req: { token: number } | null) => void;
}) {
  const host = useSideWorkbenchChrome({
    hostRef,
    projectId: "p1",
    projectPath: "/repo",
    sessionId: "s1",
    asideCollapsed: false,
    phoneLayout: false,
    resourceOpenTarget: null,
  });
  const dock = useTerminalDock();
  useEffect(() => {
    onState?.(host.sideWorkbench);
  }, [host.sideWorkbench, onState]);
  useEffect(() => {
    onCloseRequest?.(host.closeActiveSideRequest);
  }, [host.closeActiveSideRequest, onCloseRequest]);
  return (
    <>
      <div className="sw-dock-term" data-open={dock.open ? "true" : "false"}>
        {Object.entries(dock.scopes).flatMap(([scope, ds]) =>
          ds.tabs.map((t) => (
            <div
              key={`${scope}:${t.tabId}`}
              data-terminal-dock-scope={scope}
              hidden={!(dock.open && t.tabId === ds.activeTabId)}
            >
              <input data-testid="terminal-focus-target" />
            </div>
          )),
        )}
      </div>
      <input data-testid="outside-focus-target" />
      <button
        type="button"
        data-testid="open-terminal"
        onClick={() => host.openPicker("terminal")}
      />
      <button
        type="button"
        data-testid="open-file"
        onClick={() => host.openPicker("file")}
      />
    </>
  );
}

function setup() {
  const hostRef = {
    current: {
      ...createSideWorkbenchChromeHost(),
      asideCollapsed: () => false,
      closeAsidePane: vi.fn(),
    },
  };
  let latestStrip: SideWorkbenchState | null = null;
  let latestCloseReq: { token: number } | null = null;
  const view = render(
    <Harness
      hostRef={hostRef}
      onState={(s) => (latestStrip = s)}
      onCloseRequest={(req) => (latestCloseReq = req)}
    />,
  );
  const fireMenuClose = () =>
    act(() => {
      listeners.get(APP_CLOSE_TAB_OR_WINDOW_EVENT)?.();
    });
  return {
    ...view,
    hostRef,
    fireMenuClose,
    strip: () => latestStrip as SideWorkbenchState | null,
    closeReq: () => latestCloseReq,
  };
}

describe("⌘W close routing with bottom terminal dock (desktop menu event)", () => {
  beforeEach(() => {
    resetTerminalDockStoreForTests();
    windowClose.mockClear();
    document.body.innerHTML = "";
  });

  afterEach(() => {
    cleanup();
    listeners.clear();
  });

  it("closes the focused terminal tab instead of the window or file tab", async () => {
    const ctx = setup();
    fireEvent.click(ctx.getByTestId("open-file"));
    fireEvent.click(ctx.getByTestId("open-terminal"));
    fireEvent.click(ctx.getByTestId("open-terminal"));
    await waitFor(() => expect(ctx.getAllByTestId("terminal-focus-target")).toHaveLength(2));

    const activeTermBefore = getTerminalDockState().scopes["session:s1"]?.activeTabId;
    (ctx.getAllByTestId("terminal-focus-target").find((el) => !el.closest("[hidden]")) as HTMLInputElement).focus();

    ctx.fireMenuClose();

    const dock = getTerminalDockState();
    expect(windowClose).not.toHaveBeenCalled();
    expect(dock.open).toBe(true);
    expect(dock.scopes["session:s1"]?.tabs).toHaveLength(1);
    expect(dock.scopes["session:s1"]?.tabs.some((t) => t.tabId === activeTermBefore)).toBe(false);
    expect(ctx.hostRef.current.closeAsidePane).not.toHaveBeenCalled();
    expect(ctx.strip()?.tabs.some((t) => t.kind === "file")).toBe(true);
  });

  it("closes the terminal and collapses the aside when the last tab and strip are empty", async () => {
    const ctx = setup();
    fireEvent.click(ctx.getByTestId("open-terminal"));
    await waitFor(() => expect(ctx.getByTestId("terminal-focus-target")).toBeTruthy());
    (ctx.getByTestId("terminal-focus-target") as HTMLInputElement).focus();

    ctx.fireMenuClose();

    expect(getTerminalDockState().open).toBe(false);
    expect(getTerminalDockState().scopes["session:s1"]).toBeUndefined();
    expect(ctx.hostRef.current.closeAsidePane).toHaveBeenCalledTimes(1);
    expect(windowClose).not.toHaveBeenCalled();
  });

  it("keeps the terminal alive when focus is outside and closes the strip tab instead", async () => {
    const ctx = setup();
    fireEvent.click(ctx.getByTestId("open-terminal"));
    fireEvent.click(ctx.getByTestId("open-file"));
    await waitFor(() => expect(ctx.getByTestId("terminal-focus-target")).toBeTruthy());
    (ctx.getByTestId("outside-focus-target") as HTMLInputElement).focus();

    ctx.fireMenuClose();

    expect(getTerminalDockState().scopes["session:s1"]?.tabs).toHaveLength(1);
    expect(ctx.closeReq()).not.toBeNull();
    expect(ctx.strip()?.tabs).toHaveLength(1);
    expect(windowClose).not.toHaveBeenCalled();
  });

  it("closes the window when strip and focused terminal are both absent", async () => {
    const ctx = setup();
    expect(ctx.strip()?.tabs).toHaveLength(0);
    ctx.fireMenuClose();
    await waitFor(() => expect(windowClose).toHaveBeenCalledTimes(1));
  });
});
