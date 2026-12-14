// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { browserCall } = vi.hoisted(() => ({ browserCall: vi.fn() }));
vi.mock("@/lib/api", () => ({ isTauri: () => true, sideBrowserCall: browserCall }));

import { useBrowserPicker } from "./useBrowserPicker";

afterEach(() => vi.clearAllMocks());

describe("useBrowserPicker", () => {
  it("installs, polls while active, and tears down when disabled", async () => {
    browserCall.mockImplementation(async (_label: string, _method: string, params: { action: string }) => {
      if (params.action === "read") {
        return JSON.stringify({ ok: true, enabled: true, selection: null });
      }
      return JSON.stringify({ ok: true, enabled: params.action === "start" });
    });
    const { unmount } = renderHook(() =>
      useBrowserPicker("resource-browser-1", true, true, false),
    );
    await waitFor(() =>
      expect(browserCall).toHaveBeenCalledWith(
        "resource-browser-1",
        "picker",
        { action: "read" },
      ),
    );
    unmount();
    await waitFor(() =>
      expect(browserCall).toHaveBeenCalledWith(
        "resource-browser-1",
        "picker",
        { action: "stop" },
      ),
    );
  });

  it("re-installs the picker when navigation resets the runtime state", async () => {
    let readCount = 0;
    browserCall.mockImplementation(async (_label: string, _method: string, params: { action: string }) => {
      if (params.action === "read") {
        readCount += 1;
        return JSON.stringify({ ok: true, enabled: readCount !== 2, selection: null });
      }
      return JSON.stringify({ ok: true, enabled: params.action === "start" });
    });
    const { unmount } = renderHook(() =>
      useBrowserPicker("resource-browser-1", true, true, false),
    );
    await waitFor(() => expect(readCount).toBeGreaterThanOrEqual(2));
    await waitFor(() =>
      expect(
        browserCall.mock.calls.filter(([, , params]) => params.action === "start"),
      ).toHaveLength(2),
    );
    unmount();
  });

  it("pauses polling during page loads and resumes after loading", async () => {
    browserCall.mockImplementation(async (_label: string, _method: string, params: { action: string }) => {
      if (params.action === "read") {
        return JSON.stringify({ ok: true, enabled: true, selection: null });
      }
      return JSON.stringify({ ok: true, enabled: params.action === "start" });
    });
    const { rerender, unmount } = renderHook(
      ({ loading }) => useBrowserPicker("resource-browser-1", true, true, loading),
      { initialProps: { loading: true } },
    );
    await waitFor(() =>
      expect(browserCall).toHaveBeenCalledWith(
        "resource-browser-1",
        "picker",
        { action: "start" },
      ),
    );
    expect(browserCall.mock.calls.some(([, , params]) => params.action === "read")).toBe(false);
    rerender({ loading: false });
    await waitFor(() =>
      expect(browserCall).toHaveBeenCalledWith(
        "resource-browser-1",
        "picker",
        { action: "read" },
      ),
    );
    unmount();
  });
});
