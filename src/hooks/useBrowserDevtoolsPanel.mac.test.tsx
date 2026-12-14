// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { browserCall, platform, openDevtools, closeDevtools, devtoolsOpen } = vi.hoisted(
  () => ({
    browserCall: vi.fn(),
    platform: vi.fn(() => "mac"),
    openDevtools: vi.fn(async () => undefined),
    closeDevtools: vi.fn(async () => undefined),
    devtoolsOpen: vi.fn(async () => false),
  }),
);
vi.mock("@/lib/appPlatform", () => ({ detectAppPlatform: platform }));
vi.mock("@/lib/api", () => ({
  isTauri: () => true,
  sideBrowserCall: browserCall,
  sideBrowserOpenDevtools: openDevtools,
  sideBrowserCloseDevtools: closeDevtools,
  sideBrowserDevtoolsOpen: devtoolsOpen,
}));

import { useBrowserDevtoolsPanel } from "./useBrowserDevtoolsPanel";

afterEach(() => vi.clearAllMocks());

describe("useBrowserDevtoolsPanel on macOS", () => {
  it("opens native DevTools when the host reports it closed", async () => {
    devtoolsOpen.mockResolvedValueOnce(false);
    const { result } = renderHook(() =>
      useBrowserDevtoolsPanel("resource-browser-1", true, false, false),
    );
    let error: string | null = null;
    await act(async () => {
      error = await result.current.toggle();
    });

    expect(error).toBeNull();
    expect(openDevtools).toHaveBeenCalledWith("resource-browser-1");
    expect(closeDevtools).not.toHaveBeenCalled();
    expect(browserCall).not.toHaveBeenCalled();
    expect(result.current.open).toBe(true);
  });

  it("closes native DevTools when the host reports it open", async () => {
    devtoolsOpen.mockResolvedValueOnce(true);
    const { result } = renderHook(() =>
      useBrowserDevtoolsPanel("resource-browser-3", true, false, false),
    );
    let error: string | null = null;
    await act(async () => {
      error = await result.current.toggle();
    });

    expect(error).toBeNull();
    expect(closeDevtools).toHaveBeenCalledWith("resource-browser-3");
    expect(openDevtools).not.toHaveBeenCalled();
    expect(browserCall).not.toHaveBeenCalled();
    expect(result.current.open).toBe(false);
  });

  it("returns native DevTools errors to the existing notice path", async () => {
    devtoolsOpen.mockResolvedValueOnce(false);
    openDevtools.mockRejectedValueOnce(new Error("DevTools unavailable"));
    const { result } = renderHook(() =>
      useBrowserDevtoolsPanel("resource-browser-2", true, false, false),
    );
    let error: string | null = null;
    await act(async () => {
      error = await result.current.toggle();
    });

    expect(error).toBe("DevTools unavailable");
    expect(openDevtools).toHaveBeenCalledWith("resource-browser-2");
    expect(browserCall).not.toHaveBeenCalled();
  });

  it("mirrors native DevTools state changes from the host", async () => {
    devtoolsOpen.mockResolvedValueOnce(true).mockResolvedValue(false);
    const { result, unmount } = renderHook(() =>
      useBrowserDevtoolsPanel("resource-browser-4", true, true, false),
    );

    await waitFor(() => expect(result.current.open).toBe(true));
    await waitFor(() => expect(result.current.open).toBe(false), { timeout: 3000 });
    expect(browserCall).not.toHaveBeenCalled();
    unmount();
  });
});
