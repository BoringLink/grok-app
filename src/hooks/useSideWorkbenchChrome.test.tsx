// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_CLOSE_TAB_OR_WINDOW_EVENT } from "@/lib/confirmQuit";
import {
  getTerminalDockState,
  resetTerminalDockStoreForTests,
} from "@/lib/terminalDockStore";
import { useTerminalDock } from "@/hooks/useTerminalDock";

const { listeners, windowClose } = vi.hoisted(() => ({
  listeners: new Map<string, (payload: unknown) => void>(),
  windowClose: vi.fn(async () => undefined),
}));
vi.mock("@/lib/api", () => ({
  isTauri: () => true,
  gitStatus: vi.fn(async () => ({ available: false })),
  sideBrowserReportActive: vi.fn(async () => undefined),
  listen: vi.fn(async (event: string, handler: (payload: unknown) => void) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ close: windowClose }),
}));

import { createSideWorkbenchChromeHost, useSideWorkbenchChrome, type SideWorkbenchChromeHost } from "./useSideWorkbenchChrome";

afterEach(() => {
  cleanup();
  listeners.clear();
});

describe("side-browser agent bridge", () => {
  it("opens an agent-requested browser tab", async () => {
    const hostRef = { current: createSideWorkbenchChromeHost() };
    const { result } = renderHook(() => useSideWorkbenchChrome({
      hostRef, projectId: null, projectPath: null, sessionId: null,
      asideCollapsed: false, phoneLayout: false, resourceOpenTarget: null,
    }));
    await waitFor(() => expect(listeners.has("side-browser://agent-open")).toBe(true));
    act(() => listeners.get("side-browser://agent-open")?.({ url: "https://example.com", newTab: false }));
    await waitFor(() => expect(result.current.sideWorkbench.tabs.some((tab) => tab.kind === "browser" && tab.url === "https://example.com")).toBe(true));
    act(() => listeners.get("side-browser://agent-open")?.({ url: "https://example.com", newTab: true }));
    await waitFor(() => expect(result.current.sideWorkbench.tabs.filter((tab) => tab.kind === "browser" && tab.url === "https://example.com")).toHaveLength(2));
  });

  it("opens a new tab and focuses it for a page popup", async () => {
    const hostRef = { current: createSideWorkbenchChromeHost() };
    const { result } = renderHook(() => useSideWorkbenchChrome({
      hostRef, projectId: null, projectPath: null, sessionId: null,
      asideCollapsed: false, phoneLayout: false, resourceOpenTarget: null,
    }));
    await waitFor(() => expect(listeners.has("side-browser://popup-open")).toBe(true));
    act(() => listeners.get("side-browser://popup-open")?.({ url: "https://example.com/popup" }));
    await waitFor(() => {
      const tab = result.current.sideWorkbench.tabs.find((t) => t.kind === "browser" && t.url === "https://example.com/popup");
      expect(tab).toBeTruthy();
      // 新标签必须成为当前标签（浏览器里点 target=_blank 就是切过去）。
      expect(result.current.sideWorkbench.activeId).toBe(tab?.id);
    });
  });

  it("reuses the native popup label and removes tabs closed by the page", async () => {
    const hostRef = { current: createSideWorkbenchChromeHost() };
    const { result } = renderHook(() => useSideWorkbenchChrome({
      hostRef, projectId: null, projectPath: null, sessionId: null,
      asideCollapsed: false, phoneLayout: false, resourceOpenTarget: null,
    }));
    await waitFor(() => expect(listeners.has("side-browser://popup-open")).toBe(true));
    act(() => listeners.get("side-browser://popup-open")?.({
      url: "https://example.com/native-popup",
      label: "resource-browser-native-popup",
    }));
    let popupId: string | undefined;
    await waitFor(() => {
      const tab = result.current.sideWorkbench.tabs.find(
        (candidate) => candidate.kind === "browser" && candidate.url === "https://example.com/native-popup",
      );
      expect(tab?.kind).toBe("browser");
      if (tab?.kind === "browser") {
        popupId = tab.id;
        expect(tab.webviewLabel).toBe("resource-browser-native-popup");
      }
    });

    act(() => listeners.get("side-browser://closed")?.({ label: "unknown-label" }));
    expect(result.current.sideWorkbench.tabs.some((tab) => tab.id === popupId)).toBe(true);
    act(() => listeners.get("side-browser://closed")?.({ label: "resource-browser-native-popup" }));
    await waitFor(() => expect(result.current.sideWorkbench.tabs.some((tab) => tab.id === popupId)).toBe(false));
    act(() => listeners.get("side-browser://closed")?.({ label: "resource-browser-native-popup" }));
    expect(result.current.sideWorkbench.tabs.some((tab) => tab.id === popupId)).toBe(false);
  });
});

function ChromeHarness({ hostRef }: { hostRef: { current: SideWorkbenchChromeHost } }) {
  const host = useSideWorkbenchChrome({
    hostRef, projectId: "p1", projectPath: "/repo", sessionId: "s1",
    asideCollapsed: false, phoneLayout: false, resourceOpenTarget: null,
  });
  const dock = useTerminalDock();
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
              <input data-testid="term-input" />
            </div>
          )),
        )}
      </div>
      <input data-testid="outside-input" />
      <button type="button" data-testid="open-terminal" onClick={() => host.openPicker("terminal")} />
      <button type="button" data-testid="open-file" onClick={() => host.openPicker("file")} />
      <output data-testid="strip-count">{host.sideWorkbench.tabs.length}</output>
    </>
  );
}

describe("⌘W close routing with bottom terminal dock (desktop menu event)", () => {
  afterEach(() => resetTerminalDockStoreForTests());

  function setup() {
    const closeAsidePane = vi.fn();
    const hostRef = {
      current: {
        ...createSideWorkbenchChromeHost(),
        asideCollapsed: () => false,
        closeAsidePane,
      },
    };
    render(<ChromeHarness hostRef={hostRef} />);
    return {
      closeAsidePane,
      close: () => act(() => listeners.get(APP_CLOSE_TAB_OR_WINDOW_EVENT)?.()),
      focusVisibleTerm: async () => {
        await waitFor(() => expect(screen.getAllByTestId("term-input").length).toBeGreaterThan(0));
        (screen.getAllByTestId("term-input").find((el) => !el.closest("[hidden]")) as HTMLInputElement).focus();
      },
      stripCount: () => Number(screen.getByTestId("strip-count").textContent),
    };
  }

  it("closes the focused terminal tab instead of the window or file tab", async () => {
    const ctx = setup();
    fireEvent.click(screen.getByTestId("open-file"));
    fireEvent.click(screen.getByTestId("open-terminal"));
    fireEvent.click(screen.getByTestId("open-terminal"));
    await ctx.focusVisibleTerm();
    const activeBefore = getTerminalDockState().scopes["session:s1"]?.activeTabId;

    ctx.close();

    const dock = getTerminalDockState();
    expect(windowClose).not.toHaveBeenCalled();
    expect(dock.scopes["session:s1"]?.tabs.map((t) => t.tabId)).not.toContain(activeBefore);
    expect(dock.scopes["session:s1"]?.tabs).toHaveLength(1);
    expect(ctx.closeAsidePane).not.toHaveBeenCalled();
    expect(ctx.stripCount()).toBe(1);
  });

  it("closes the last terminal and collapses the aside when strip is empty", async () => {
    const ctx = setup();
    fireEvent.click(screen.getByTestId("open-terminal"));
    await ctx.focusVisibleTerm();

    ctx.close();

    expect(getTerminalDockState().open).toBe(false);
    expect(getTerminalDockState().scopes["session:s1"]).toBeUndefined();
    expect(ctx.closeAsidePane).toHaveBeenCalledTimes(1);
    expect(windowClose).not.toHaveBeenCalled();
  });

  it("keeps the terminal alive when focus is outside and closes the strip tab instead", async () => {
    const ctx = setup();
    fireEvent.click(screen.getByTestId("open-terminal"));
    fireEvent.click(screen.getByTestId("open-file"));
    await ctx.focusVisibleTerm();
    (screen.getByTestId("outside-input") as HTMLInputElement).focus();

    ctx.close();

    expect(getTerminalDockState().scopes["session:s1"]?.tabs).toHaveLength(1);
    expect(ctx.stripCount()).toBe(1);
    expect(windowClose).not.toHaveBeenCalled();
  });

  it("closes the window when strip and focused terminal are both absent", async () => {
    const ctx = setup();
    ctx.close();
    await waitFor(() => expect(windowClose).toHaveBeenCalledTimes(1));
  });
});
