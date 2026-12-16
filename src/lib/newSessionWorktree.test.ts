import { describe, expect, it } from "vitest";
import {
  NEW_SESSION_WORKTREE_STORAGE_KEY,
  isNewSessionWorktreeEnabled,
  loadNewSessionWorktreeChoices,
  newSessionWorktreeKey,
  normalizeDraftWorktree,
  saveNewSessionWorktreeChoice,
} from "@/lib/newSessionWorktree";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    data,
  };
}

describe("newSessionWorktree", () => {
  it("is off until the user turns it on for a workspace", () => {
    const storage = memoryStorage();
    expect(isNewSessionWorktreeEnabled(loadNewSessionWorktreeChoices(storage), "p1")).toBe(
      false,
    );
    saveNewSessionWorktreeChoice("p1", true, storage);
    const choices = loadNewSessionWorktreeChoices(storage);
    expect(isNewSessionWorktreeEnabled(choices, "p1")).toBe(true);
    // 其他 workspace 不受影响。
    expect(isNewSessionWorktreeEnabled(choices, "p2")).toBe(false);
    expect(isNewSessionWorktreeEnabled(choices, null)).toBe(false);
  });

  it("drops the entry when the option is turned off again", () => {
    const storage = memoryStorage();
    saveNewSessionWorktreeChoice("p1", true, storage);
    const choices = saveNewSessionWorktreeChoice("p1", false, storage);
    expect(choices).toEqual({});
    expect(storage.data.get(NEW_SESSION_WORKTREE_STORAGE_KEY)).toBe("{}");
  });

  it("treats invalid or non-boolean stored data as off", () => {
    expect(loadNewSessionWorktreeChoices(memoryStorage({ [NEW_SESSION_WORKTREE_STORAGE_KEY]: "{oops" }))).toEqual({});
    expect(
      loadNewSessionWorktreeChoices(
        memoryStorage({
          [NEW_SESSION_WORKTREE_STORAGE_KEY]: JSON.stringify({ p1: "yes", p2: true }),
        }),
      ),
    ).toEqual({ p2: true });
  });

  it("keys the orphan workspace like the composer draft", () => {
    expect(newSessionWorktreeKey(null)).toBe("__orphan__");
    expect(newSessionWorktreeKey("  ")).toBe("__orphan__");
    expect(newSessionWorktreeKey("p1")).toBe("p1");
  });

  it("normalizes a draft worktree binding", () => {
    expect(normalizeDraftWorktree(" /wt/feat ", " feat ")).toEqual({
      path: "/wt/feat",
      branch: "feat",
    });
    expect(normalizeDraftWorktree("/wt/feat", "")).toEqual({
      path: "/wt/feat",
      branch: null,
    });
    expect(normalizeDraftWorktree("   ", "feat")).toBeNull();
    expect(normalizeDraftWorktree(null, null)).toBeNull();
  });
});
