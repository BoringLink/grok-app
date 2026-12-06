/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODE_INTEL_SYMBOL_INDEX_PREF_KEY,
  saveCodeIntelSymbolIndexEnabled,
} from "@/lib/codeIntel/settingsPref";
import { useCodeIntelSymbolIndexEnabled } from "./useCodeIntelSymbolIndexEnabled";

afterEach(() => {
  localStorage.clear();
});

describe("useCodeIntelSymbolIndexEnabled", () => {
  it("updates mounted file panes when the setting changes", () => {
    const { result } = renderHook(() => useCodeIntelSymbolIndexEnabled());

    expect(result.current).toBe(true);
    act(() => saveCodeIntelSymbolIndexEnabled(false));
    expect(result.current).toBe(false);
    act(() => saveCodeIntelSymbolIndexEnabled(true));
    expect(result.current).toBe(true);
  });

  it("reads cross-window storage changes", () => {
    const { result } = renderHook(() => useCodeIntelSymbolIndexEnabled());
    localStorage.setItem(CODE_INTEL_SYMBOL_INDEX_PREF_KEY, "0");

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: CODE_INTEL_SYMBOL_INDEX_PREF_KEY }),
      );
    });

    expect(result.current).toBe(false);
  });
});
