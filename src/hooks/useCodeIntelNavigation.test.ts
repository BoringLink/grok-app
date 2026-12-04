/**
 * @vitest-environment jsdom
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useCodeIntelNavigation } from "./useCodeIntelNavigation";

afterEach(() => {
  cleanup();
});

const a = { path: "/repo/src/a.ts", line: 2, column: 3 };
const b = { path: "/repo/src/b.ts", line: 9, column: 1 };

describe("useCodeIntelNavigation", () => {
  it("pushes the target and opens it", () => {
    const open = vi.fn();
    const { result } = renderHook(() => useCodeIntelNavigation(open));

    act(() => result.current.push(a));

    expect(open).toHaveBeenCalledWith("/repo/src/a.ts", undefined, {
      line: 2,
      column: 3,
    });
    expect(result.current.canGoBack).toBe(false);
    expect(result.current.current).toEqual(a);
  });

  it("pushes the origin before the target and walks back", () => {
    const open = vi.fn();
    const { result } = renderHook(() => useCodeIntelNavigation(open));

    act(() => result.current.push(a));
    act(() => result.current.push(b, a));
    expect(result.current.canGoBack).toBe(true);

    act(() => result.current.back());

    expect(open).toHaveBeenLastCalledWith("/repo/src/a.ts", undefined, {
      line: 2,
      column: 3,
    });
    expect(result.current.canGoForward).toBe(true);

    act(() => result.current.forward());

    expect(open).toHaveBeenLastCalledWith("/repo/src/b.ts", undefined, {
      line: 9,
      column: 1,
    });
  });

  it("does not duplicate the origin when it is already current", () => {
    const open = vi.fn();
    const { result } = renderHook(() => useCodeIntelNavigation(open));

    act(() => result.current.push(a));
    act(() => result.current.push(b, a));
    act(() => result.current.back());
    expect(result.current.canGoBack).toBe(false);
  });
});
