import { afterEach, describe, expect, it } from "vitest";
import {
  customRemapClaimingNumberChord,
  isSessionHotkeySuppressed,
  isSessionNumberChord,
  matchSessionNumberSlot,
  updateHeldModifierCodes,
  metaHeldFromCodes,
  ctrlHeldFromCodes,
  sessionNumberBadgeMap,
  sessionNumberSlots,
} from "./sessionHotkeys";
import { SHORTCUT_REMAP_STORAGE_KEY } from "./shortcutRemap";

afterEach(() => {
  localStorage.removeItem(SHORTCUT_REMAP_STORAGE_KEY);
});

function ev(partial: Partial<Parameters<typeof matchSessionNumberSlot>[0]> = {}) {
  return {
    key: "1",
    code: "Digit1",
    shiftKey: false,
    ...partial,
  };
}

describe("matchSessionNumberSlot", () => {
  it("maps top-row digits 1..9 via key and code", () => {
    for (let n = 1; n <= 9; n++) {
      expect(matchSessionNumberSlot(ev({ key: String(n), code: `Digit${n}` }))).toBe(n);
      // key alone (code omitted / layout shift like French AZERTY & -> Digit1)
      expect(matchSessionNumberSlot(ev({ key: String(n), code: "" }))).toBe(n);
      expect(matchSessionNumberSlot(ev({ key: "shifted", code: `Digit${n}` }))).toBe(n);
    }
  });

  it("rejects Shift on top-row AND numpad digits so OS/IME chords are never hijacked", () => {
    expect(
      matchSessionNumberSlot(ev({ key: String(2), code: "Numpad2", shiftKey: true })),
    ).toBeNull();
    expect(
      matchSessionNumberSlot(ev({ key: "@", code: "Digit2", shiftKey: true })),
    ).toBeNull();
    expect(
      matchSessionNumberSlot(ev({ key: "End", code: "Numpad1", shiftKey: true })),
    ).toBeNull();
  });

  it("never matches 0 (reserved for zoom reset), shift+digit, alt, repeat, composing, or non-digits", () => {
    expect(matchSessionNumberSlot(ev({ key: "0", code: "Digit0" }))).toBeNull();
    expect(matchSessionNumberSlot(ev({ key: "0", code: "Numpad0" }))).toBeNull();
    expect(matchSessionNumberSlot(ev({ key: "!", shiftKey: true }))).toBeNull();
    expect(matchSessionNumberSlot(ev({ altKey: true }))).toBeNull();
    expect(matchSessionNumberSlot(ev({ repeat: true }))).toBeNull();
    expect(matchSessionNumberSlot(ev({ isComposing: true }))).toBeNull();
    expect(matchSessionNumberSlot(ev({ key: "Tab", code: "Tab" }))).toBeNull();
    expect(matchSessionNumberSlot(ev({ key: "a", code: "KeyA" }))).toBeNull();
  });
});

describe("isSessionNumberChord", () => {
  it("requires metaKey or ctrlKey and no alt/composing/repeat", () => {
    expect(
      isSessionNumberChord({
        key: "3",
        code: "Digit3",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(
      isSessionNumberChord({
        key: "3",
        code: "Digit3",
        metaKey: false,
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(
      isSessionNumberChord({
        key: "3",
        code: "Digit3",
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(false);
  });
});

describe("sessionNumberSlots", () => {
  it("orders current first, then MRU, then visible sidebar, then live catalog, deduped and capped at 9", () => {
    const mru = ["m1", "cur", "m2", "archived", "m1", "gone"];
    const visible = ["s1", "m2", "s2", "cur", "s3"];
    const live = ["cur", "m1", "m2", "s1", "s2", "s3", "extra1", "extra2", "extra3", "extra4"];
    const slots = sessionNumberSlots(mru, visible, "cur", live);
    expect(slots).toEqual([
      "cur",
      "m1",
      "m2",
      "s1",
      "s2",
      "s3",
      "extra1",
      "extra2",
      "extra3",
    ]);
    expect(slots).toHaveLength(9);
    expect(new Set(slots).size).toBe(9);
  });

  it("falls back to sidebar visual order when MRU is empty or a fresh session is selected", () => {
    const live = ["a", "b", "c", "d"];
    expect(sessionNumberSlots([], ["c", "a", "b"], "c", live)).toEqual([
      "c",
      "a",
      "b",
      "d",
    ]);
    expect(sessionNumberSlots(["gone"], ["b", "a"], null, ["a", "b"])).toEqual([
      "b",
      "a",
    ]);
  });

  it("drops archived/non-live MRU entries and never emits empty ids", () => {
    expect(sessionNumberSlots(["x", "  "], ["y"], " ", ["y"])).toEqual(["y"]);
    expect(sessionNumberSlots(["x"], [], null, [])).toEqual([]);
    expect(sessionNumberSlots(["a"], ["b"], "a", ["a", "b"], 0)).toEqual([]);
  });

  it("badge map matches 1-based positions in slots", () => {
    const slots = ["s1", "s2", "s3"];
    const map = sessionNumberBadgeMap(slots);
    expect(map.get("s1")).toBe(1);
    expect(map.get("s2")).toBe(2);
    expect(map.get("s3")).toBe(3);
    expect(map.get("other")).toBeUndefined();
  });
});

describe("isSessionHotkeySuppressed", () => {
  const base = {
    sidebarHidden: false,
    overlayOpen: false,
    recording: false,
    settingsOpen: false,
    windowFocused: true,
  };

  it("is false only when every gate is clear", () => {
    expect(isSessionHotkeySuppressed(base)).toBe(false);
    expect(isSessionHotkeySuppressed({ ...base, sidebarHidden: true })).toBe(true);
    expect(isSessionHotkeySuppressed({ ...base, overlayOpen: true })).toBe(true);
    expect(isSessionHotkeySuppressed({ ...base, recording: true })).toBe(true);
    expect(isSessionHotkeySuppressed({ ...base, settingsOpen: true })).toBe(true);
    expect(isSessionHotkeySuppressed({ ...base, windowFocused: false })).toBe(true);
  });
});

describe("updateHeldModifierCodes", () => {
  it("only tracks physical Meta/Control keydowns (never non-modifier keys carrying metaKey)", () => {
    let codes = new Set<string>();
    codes = updateHeldModifierCodes(codes, {
      type: "keydown",
      key: "b",
      code: "KeyB",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    });
    expect(metaHeldFromCodes(codes)).toBe(false);
    expect(ctrlHeldFromCodes(codes)).toBe(false);

    codes = updateHeldModifierCodes(codes, {
      type: "keydown",
      key: "Meta",
      code: "MetaLeft",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    });
    expect(metaHeldFromCodes(codes)).toBe(true);
  });

  it("supports right-side Meta and Control keys independently", () => {
    let codes = updateHeldModifierCodes(new Set(), {
      type: "keydown",
      key: "Meta",
      code: "MetaRight",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    });
    expect(metaHeldFromCodes(codes)).toBe(true);

    // Releasing MetaLeft while MetaRight is still down keeps meta held.
    codes = updateHeldModifierCodes(codes, {
      type: "keyup",
      key: "Meta",
      code: "MetaLeft",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    });
    // e.metaKey is false on keyup once all metas released, or true while one held:
    // with code MetaLeft + metaKey true, only MetaLeft was removed; MetaRight stays.
    expect(metaHeldFromCodes(codes)).toBe(true);
  });

  it("clears meta on swallowed-keyup keyup with metaKey=false", () => {
    let codes = updateHeldModifierCodes(new Set(["MetaLeft"]), {
      type: "keydown",
      key: "Meta",
      code: "MetaLeft",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    });
    codes = updateHeldModifierCodes(codes, {
      type: "keyup",
      key: "Tab",
      code: "Tab",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    });
    expect(metaHeldFromCodes(codes)).toBe(false);
  });
});

describe("customRemapClaimingNumberChord", () => {
  const chordEvent = {
    key: "2",
    code: "Digit2",
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
  };

  it("returns null without custom remaps and for default mod+key chords", () => {
    expect(customRemapClaimingNumberChord(chordEvent, {})).toBeNull();
  });

  it("detects a user remap of a remappable action to mod+2", () => {
    const hit = customRemapClaimingNumberChord(chordEvent, { search: "mod+2" });
    expect(hit).toEqual({ actionId: "search", chord: "mod+2" });
    expect(
      customRemapClaimingNumberChord(
        { ...chordEvent, metaKey: false, ctrlKey: true },
        { search: "mod+2" },
      ),
    ).toEqual({ actionId: "search", chord: "mod+2" });
  });

  it("ignores non-remappable ids and Alt chords", () => {
    expect(customRemapClaimingNumberChord(chordEvent, { quit: "mod+2" })).toBeNull();
    expect(
      customRemapClaimingNumberChord({ ...chordEvent, altKey: true }, { search: "mod+2" }),
    ).toBeNull();
  });

  it("detects Shift-modified custom remaps recorded via chordFromKeyboardEvent", () => {
    // Settings records Cmd+Shift+2 (key="@", shift=true) via chordFromKeyboardEvent as "mod+shift+@".
    expect(
      customRemapClaimingNumberChord(
        { ...chordEvent, key: "@", shiftKey: true },
        { search: "mod+shift+@" },
      ),
    ).toEqual({ actionId: "search", chord: "mod+shift+@" });
    expect(
      customRemapClaimingNumberChord(
        { ...chordEvent, shiftKey: true },
        { search: "mod+shift+2" },
      ),
    ).toEqual({ actionId: "search", chord: "mod+shift+2" });
  });

  it("respects ctrl-only custom remaps vs meta-only events (chordFromKeyboardEvent encodes mod for ctrl+digit)", () => {
    // chordFromKeyboardEvent stores mod+2 for Ctrl+digit (non-ctrl+tab/space),
    // matching Settings' recording format; it must not yield on Meta+digit if
    // the chord is ctrl-only — use chordFromKeyboardEvent's exact encoding.
    expect(customRemapClaimingNumberChord(chordEvent, { search: "ctrl+2" })).toBeNull();
  });

  it("does not yield a number slot to custom remaps using Alt (handled before alt check)", () => {
    expect(
      customRemapClaimingNumberChord({ ...chordEvent, altKey: true }, { search: "mod+alt+2" }),
    ).toBeNull();
  });
});
