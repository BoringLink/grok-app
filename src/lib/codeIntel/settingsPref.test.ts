/** @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import {
  CODE_INTEL_SEMANTIC_CHANGE_EVENT,
  CODE_INTEL_SEMANTIC_PREF_KEY,
  loadCodeIntelSemanticEnabled,
  saveCodeIntelSemanticEnabled,
} from "./settingsPref";

describe("semantic enhancement preference", () => {
  it("defaults to on and reads persisted off values", () => {
    let value: string | null = null;
    const storage = { getItem: vi.fn(() => value) };
    expect(loadCodeIntelSemanticEnabled(storage)).toBe(true);
    value = "0";
    expect(loadCodeIntelSemanticEnabled(storage)).toBe(false);
  });

  it("persists changes and notifies mounted editors", () => {
    const storage = { setItem: vi.fn() };
    const listener = vi.fn();
    window.addEventListener(CODE_INTEL_SEMANTIC_CHANGE_EVENT, listener);

    saveCodeIntelSemanticEnabled(false, storage);

    expect(storage.setItem).toHaveBeenCalledWith(CODE_INTEL_SEMANTIC_PREF_KEY, "0");
    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0]?.[0] as CustomEvent).detail).toBe(false);
    window.removeEventListener(CODE_INTEL_SEMANTIC_CHANGE_EVENT, listener);
  });
});
