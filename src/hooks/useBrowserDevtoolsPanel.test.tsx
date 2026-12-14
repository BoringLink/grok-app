// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { browserCall, platform } = vi.hoisted(() => ({
  browserCall: vi.fn(),
  platform: vi.fn(() => "linux"),
}));
vi.mock("@/lib/appPlatform", () => ({ detectAppPlatform: platform }));
vi.mock("@/lib/api", () => ({
  isTauri: () => true,
  sideBrowserCall: browserCall,
}));

import { useBrowserDevtoolsPanel } from "./useBrowserDevtoolsPanel";

type Params = { action: string };

function statusResult(open: boolean) {
  return JSON.stringify({ ok: true, open, tab: "console", endpoints: [], connected: null });
}

afterEach(() => vi.clearAllMocks());

describe("useBrowserDevtoolsPanel", () => {
  it("asks the page before toggling instead of trusting React state", async () => {
    // 面板其实开着（页面内或 Agent 打开），按钮还没同步：一次点击必须关掉它。
    browserCall.mockImplementation(async (_label: string, _method: string, params: Params) =>
      statusResult(params.action === "close" ? false : true),
    );
    const { result } = renderHook(() =>
      useBrowserDevtoolsPanel("resource-browser-1", true, false, false),
    );
    let error: string | null = null;
    await act(async () => {
      error = await result.current.toggle();
    });
    expect(error).toBeNull();
    expect(browserCall.mock.calls.map(([, , params]) => params.action)).toEqual([
      "status",
      "close",
    ]);
    expect(result.current.open).toBe(false);
  });

  it("mirrors a panel the page closed on its own", async () => {
    let open = true;
    browserCall.mockImplementation(async () => statusResult(open));
    const { result, unmount } = renderHook(() =>
      useBrowserDevtoolsPanel("resource-browser-1", true, true, false),
    );
    await waitFor(() => expect(result.current.open).toBe(true));
    open = false;
    await waitFor(() => expect(result.current.open).toBe(false), { timeout: 3000 });
    unmount();
  });

  it("does not poll without a page or while the page is loading", async () => {
    browserCall.mockImplementation(async () => statusResult(false));
    const { rerender, unmount } = renderHook(
      ({ hasPage, loading }) =>
        useBrowserDevtoolsPanel("resource-browser-1", hasPage, true, loading),
      { initialProps: { hasPage: false, loading: false } },
    );
    rerender({ hasPage: true, loading: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(browserCall).not.toHaveBeenCalled();
    rerender({ hasPage: true, loading: false });
    await waitFor(() =>
      expect(browserCall).toHaveBeenCalledWith("resource-browser-1", "devtools", {
        action: "status",
      }),
    );
    unmount();
  });

  it("surfaces runtime errors from the page", async () => {
    browserCall.mockImplementation(async (_label: string, _method: string, params: Params) =>
      params.action === "status"
        ? statusResult(false)
        : JSON.stringify({ ok: false, error: "Panel unavailable" }),
    );
    const { result } = renderHook(() =>
      useBrowserDevtoolsPanel("resource-browser-1", true, false, false),
    );
    let error: string | null = null;
    await act(async () => {
      error = await result.current.toggle();
    });
    expect(error).toBe("Panel unavailable");
    expect(result.current.open).toBe(false);
  });
});
