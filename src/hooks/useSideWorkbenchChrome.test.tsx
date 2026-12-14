// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { listeners } = vi.hoisted(() => ({ listeners: new Map<string, (payload: unknown) => void>() }));
vi.mock("@/lib/api", () => ({
  isTauri: () => true,
  gitStatus: vi.fn(async () => ({ available: false })),
  sideBrowserReportActive: vi.fn(async () => undefined),
  listen: vi.fn(async (event: string, handler: (payload: unknown) => void) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  }),
}));

import { createSideWorkbenchChromeHost, useSideWorkbenchChrome } from "./useSideWorkbenchChrome";

afterEach(() => listeners.clear());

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
