import { describe, expect, it } from "vitest";
import {
  findMenuShortcutItem,
  matchRowActionKey,
  rowActionAllowed,
  rowActionShortcutDisplay,
  tipWithShortcut,
  withMenuShortcut,
} from "./rowActionShortcuts";

const mod = { metaKey: true };
const shiftMod = { metaKey: true, shiftKey: true };

describe("rowActionShortcuts", () => {
  it("maps combined list chords", () => {
    expect(matchRowActionKey({ key: "F2" })).toBeNull();
    expect(matchRowActionKey({ key: "R", ...shiftMod })).toBe("rename");
    expect(matchRowActionKey({ key: "e", ...shiftMod })).toBe("archive");
    expect(matchRowActionKey({ key: "P", ...shiftMod })).toBe("pin");
    expect(matchRowActionKey({ key: "f", ...shiftMod })).toBe("fork");
    expect(matchRowActionKey({ key: "m", ...shiftMod })).toBeNull();
    expect(matchRowActionKey({ key: "d", ...mod })).toBe("delete");
    expect(matchRowActionKey({ key: "D", ctrlKey: true })).toBe("delete");
  });

  it("ignores bare keys, typing modifiers, and IME", () => {
    expect(matchRowActionKey({ key: "e" })).toBeNull();
    expect(matchRowActionKey({ key: "d" })).toBeNull();
    expect(matchRowActionKey({ key: "Backspace", ...mod })).toBeNull();
    expect(matchRowActionKey({ key: "Delete", ...mod })).toBeNull();
    expect(matchRowActionKey({ key: "e", metaKey: true })).toBeNull();
    expect(matchRowActionKey({ key: "d", ...mod, altKey: true })).toBeNull();
    expect(matchRowActionKey({ key: "d", ...shiftMod })).toBeNull();
    expect(matchRowActionKey({ key: "e", ...shiftMod, isComposing: true })).toBeNull();
    expect(matchRowActionKey({ key: "j", ...shiftMod })).toBeNull();
  });

  it("scopes actions by row kind", () => {
    expect(rowActionAllowed("session", "delete")).toBe(true);
    expect(rowActionAllowed("session", "fork")).toBe(true);
    expect(rowActionAllowed("project", "fork")).toBe(false);
    expect(rowActionAllowed("project", "archive")).toBe(false);
    expect(rowActionAllowed("project", "pin")).toBe(true);
    expect(rowActionAllowed("task", "delete")).toBe(true);
    expect(rowActionAllowed("task", "pin")).toBe(false);
  });

  it("annotates menu items from one action id", () => {
    const item = withMenuShortcut(
      { id: "archive", label: "Archive", onClick: () => {} },
      "archive",
      "mac",
    );
    expect(item.shortcut).toBe("⌘ ⇧ E");
    expect(item.shortcutAction).toBe("archive");
    expect(
      findMenuShortcutItem(
        [
          item,
          withMenuShortcut(
            { id: "delete", label: "Delete", onClick: () => {} },
            "delete",
            "win",
          ),
        ],
        "delete",
      )?.id,
    ).toBe("delete");
  });

  it("formats delete and hover tips", () => {
    expect(rowActionShortcutDisplay("delete", "mac")).toBe("⌘ D");
    expect(rowActionShortcutDisplay("delete", "win")).toBe("Ctrl D");
    expect(tipWithShortcut("Archive", "archive")).toBe(
      `Archive  ${rowActionShortcutDisplay("archive")}`,
    );
  });
});
