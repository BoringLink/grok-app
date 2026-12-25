/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import { SESSION_MRU_STORAGE_KEY } from "@/lib/sessionMru";
import {
  getSessionMruPanelState,
  setSessionMruPanelState,
} from "@/lib/sessionMruPanelStore";
import {
  getSessionHotkeyBridge,
  resetSessionHotkeyStoreForTests,
} from "@/lib/sessionHotkeyStore";
import { useSessionMruNav } from "./useSessionMruNav";

afterEach(() => {
  cleanup();
  localStorage.clear();
  setSessionMruPanelState(null);
  resetSessionHotkeyStoreForTests();
});

beforeEach(() => {
  localStorage.clear();
  setSessionMruPanelState(null);
  resetSessionHotkeyStoreForTests();
});

function tab(
  over: Partial<KeyboardEventInit> = {},
): KeyboardEvent {
  return new KeyboardEvent("keydown", {
    key: "Tab",
    code: "Tab",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...over,
  });
}

const getRow = (id: string) => ({ title: id, projectName: "" });

describe("useSessionMruNav", () => {
  it("shows the panel on Ctrl+Tab and opens the previous chat on release", () => {
    localStorage.setItem(
      SESSION_MRU_STORAGE_KEY,
      JSON.stringify(["b", "a"]),
    );
    const opened: string[] = [];
    let current = "b";
    renderHook(() =>
      useSessionMruNav({
        getCurrentId: () => current,
        getLiveIds: () => ["a", "b"],
        getRow,
        openById: (id) => {
          opened.push(id);
          current = id;
        },
      }),
    );
    window.dispatchEvent(tab());
    expect(opened).toEqual([]);
    expect(getSessionMruPanelState()?.index).toBe(1);
    expect(getSessionMruPanelState()?.rows.map((r) => r.id)).toEqual([
      "b",
      "a",
    ]);
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" }));
    expect(opened).toEqual(["a"]);
    expect(getSessionMruPanelState()).toBeNull();
    window.dispatchEvent(tab());
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" }));
    expect(opened).toEqual(["a", "b"]);
  });

  it("walks three chats in the panel while Ctrl is held, then opens the landing chat", () => {
    localStorage.setItem(
      SESSION_MRU_STORAGE_KEY,
      JSON.stringify(["c", "b", "a"]),
    );
    const opened: string[] = [];
    let current = "c";
    const { result } = renderHook(() =>
      useSessionMruNav({
        getCurrentId: () => current,
        getLiveIds: () => ["a", "b", "c"],
        getRow,
        openById: (id) => {
          opened.push(id);
          current = id;
        },
      }),
    );
    window.dispatchEvent(tab());
    window.dispatchEvent(tab());
    expect(opened).toEqual([]);
    expect(getSessionMruPanelState()?.rows[getSessionMruPanelState()!.index]?.id).toBe(
      "a",
    );
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" }));
    expect(opened).toEqual(["a"]);
    result.current.noteOpened("a");
    expect(JSON.parse(localStorage.getItem(SESSION_MRU_STORAGE_KEY) ?? "[]")).toEqual(
      ["a", "c", "b"],
    );
  });

  it("cancels the panel on Escape without opening", () => {
    localStorage.setItem(
      SESSION_MRU_STORAGE_KEY,
      JSON.stringify(["b", "a"]),
    );
    const openById = vi.fn();
    renderHook(() =>
      useSessionMruNav({
        getCurrentId: () => "b",
        getLiveIds: () => ["a", "b"],
        getRow,
        openById,
      }),
    );
    window.dispatchEvent(tab());
    expect(getSessionMruPanelState()).not.toBeNull();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(getSessionMruPanelState()).toBeNull();
    expect(openById).not.toHaveBeenCalled();
  });

  it("ignores Cmd+Tab", () => {
    const openById = vi.fn();
    renderHook(() =>
      useSessionMruNav({
        getCurrentId: () => "b",
        getLiveIds: () => ["a", "b"],
        getRow,
        openById,
      }),
    );
    window.dispatchEvent(tab({ metaKey: true, ctrlKey: false }));
    expect(openById).not.toHaveBeenCalled();
    expect(getSessionMruPanelState()).toBeNull();
  });

  it("registers a session hotkey bridge that opens via openById and reports live ids", () => {
    let current = "b";
    const opened: string[] = [];
    renderHook(() =>
      useSessionMruNav({
        getCurrentId: () => current,
        getLiveIds: () => ["a", "b", "c"],
        getRow,
        openById: (id) => {
          opened.push(id);
          current = id;
        },
      }),
    );
    const bridge = getSessionHotkeyBridge();
    expect(bridge).not.toBeNull();
    expect(bridge!.getLiveIds()).toEqual(["a", "b", "c"]);
    expect(bridge!.getCurrentId()).toBe("b");
    expect(bridge!.isEnabled?.()).toBe(true);
    bridge!.openById("c");
    expect(opened).toEqual(["c"]);
    expect(bridge!.getCurrentId()).toBe("c");
  });

  it("Ctrl+digit while the MRU panel is open commits that index immediately", () => {
    localStorage.setItem(
      SESSION_MRU_STORAGE_KEY,
      JSON.stringify(["c", "b", "a"]),
    );
    const opened: string[] = [];
    let current = "c";
    renderHook(() =>
      useSessionMruNav({
        getCurrentId: () => current,
        getLiveIds: () => ["a", "b", "c"],
        getRow,
        openById: (id) => {
          opened.push(id);
          current = id;
        },
      }),
    );
    window.dispatchEvent(tab());
    expect(getSessionMruPanelState()).not.toBeNull();
    // Slot 3 = index 2 ("a" in snapshot ["c","b","a"] since current is "c" -> index 1 is "c" or "b")
    const thirdId = getSessionMruPanelState()!.rows[2]!.id;
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "3",
        code: "Digit3",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(opened).toEqual([thirdId]);
    expect(getSessionMruPanelState()).toBeNull();
  });

  it("Ctrl+digit does not commit past the end of the MRU list and leaves Cmd+digit alone", () => {
    localStorage.setItem(SESSION_MRU_STORAGE_KEY, JSON.stringify(["b", "a"]));
    const openById = vi.fn();
    renderHook(() =>
      useSessionMruNav({
        getCurrentId: () => "a",
        getLiveIds: () => ["a", "b"],
        getRow,
        openById,
      }),
    );
    window.dispatchEvent(tab());
    const rows = getSessionMruPanelState()!.rows.length;
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "9",
        code: "Digit9",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(openById).not.toHaveBeenCalled();
    expect(getSessionMruPanelState()?.rows).toHaveLength(rows);

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "2",
        code: "Digit2",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(getSessionMruPanelState()).not.toBeNull();
    expect(openById).not.toHaveBeenCalled();
  });

  it("Ctrl+digit out of range while MRU panel is open is still consumed and does not reach document handlers", () => {
    localStorage.setItem(SESSION_MRU_STORAGE_KEY, JSON.stringify(["b", "a"]));
    const openById = vi.fn();
    renderHook(() =>
      useSessionMruNav({
        getCurrentId: () => "a",
        getLiveIds: () => ["a", "b"],
        getRow,
        openById,
      }),
    );
    window.dispatchEvent(tab());
    let docReached = 0;
    const listener = () => { docReached += 1; };
    document.addEventListener("keydown", listener, true);
    try {
      const e = new KeyboardEvent("keydown", {
        key: "9",
        code: "Digit9",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(true);
      expect(docReached).toBe(0);
      expect(openById).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", listener, true);
    }
  });
});
