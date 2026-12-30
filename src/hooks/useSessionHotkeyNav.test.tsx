/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import "@/test/jsdomStubs";
import { act, cleanup, render, screen } from "@testing-library/react";
import { SidebarSessionRow, type SidebarSessionRowLabels } from "@/components/SidebarSessionRow";
import { SidebarTreeReveal } from "@/components/SidebarTreeReveal";
import { computeSessionHotkeySlots } from "@/hooks/useSessionHotkeyNav";
import { SessionHotkeyBadges } from "@/components/SessionHotkeyBadges";
import { setShortcutRecordingActive } from "@/lib/shortcutRemap";
import { SESSION_MRU_STORAGE_KEY } from "@/lib/sessionMru";
import { setSessionMruPanelState } from "@/lib/sessionMruPanelStore";
import {
  SESSION_HOTKEY_BADGE_DELAY_MS,
  sessionNumberSlots,
} from "@/lib/sessionHotkeys";
import {
  registerSessionHotkeyBridge,
  resetSessionHotkeyStoreForTests,
} from "@/lib/sessionHotkeyStore";

const labels: SidebarSessionRowLabels = {
  unreadAria: "Unread",
  planPendingAria: "Plan awaiting review",
  pinned: "Pinned",
  muted: "Muted",
  noteAria: "Note",
  automationsTag: "Automation",
  working: "Working",
  pin: "Pin",
  unpin: "Unpin",
  archive: "Archive",
  unarchive: "Unarchive",
  menu: "Menu",
  untitled: "Untitled",
  renameLabel: "Rename chat",
  renamePlaceholder: "Chat title",
};

function Row({
  id,
  title = id,
  archived = false,
  variant = "project",
}: {
  id: string;
  title?: string;
  archived?: boolean;
  variant?: "project" | "orphan";
}) {
  return <SidebarSessionRow {...rowProps(id, variant, archived, title)} />;
}

function rowProps(
  id: string,
  variant: "project" | "orphan" = "project",
  archived = false,
  title = id,
) {
  return {
    session: { id, title, archived, updatedAt: "2026-12-25T10:00:00Z" },
    variant,
    active: false,
    working: false,
    unread: false,
    checked: false,
    selectMode: false,
    muted: false,
    noteTitle: null,
    worktreeBadge: null,
    labels,
    locale: "en" as const,
    showRelativeTime: true,
    onOpen: vi.fn(),
    onContextMenu: vi.fn(),
    onToggleSelect: vi.fn(),
    onPin: vi.fn(),
    onArchive: vi.fn(),
    onMenu: vi.fn(),
    onRename: vi.fn(),
  };
}

function renderWorkbench(
  ids: string[],
  opts?: { liveIds?: string[]; currentId?: string | null; withBridge?: boolean },
) {
  const opened: string[] = [];
  let current: string | null | undefined = opts?.currentId ?? ids[0] ?? null;
  const liveIds = opts?.liveIds ?? ids;
  if (opts?.withBridge !== false) {
    registerSessionHotkeyBridge({
      getCurrentId: () => current,
      getLiveIds: () => liveIds,
      openById: (id) => {
        opened.push(id);
        current = id;
      },
      isEnabled: () => true,
    });
  }

  function Host() {
    return (
      <div className="workbench">
        <aside className="sidebar" data-testid="sidebar">
          {ids.map((id) => (
            <Row key={id} id={id} />
          ))}
        </aside>
        <SessionHotkeyBadges />
      </div>
    );
  }

  const utils = render(<Host />);
  return { ...utils, opened };
}

function key(type: "keydown" | "keyup", init: KeyboardEventInit): KeyboardEvent {
  const e = new KeyboardEvent(type, {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    window.dispatchEvent(e);
  });
  return e;
}

function advanceBadgeDelay(ms = SESSION_HOTKEY_BADGE_DELAY_MS) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function holdMeta(code: "MetaLeft" | "MetaRight" = "MetaLeft") {
  key("keydown", { key: "Meta", code, metaKey: true });
  advanceBadgeDelay();
}

function badgesIn(container: HTMLElement) {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[data-testid="session-order-badge"]'),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  resetSessionHotkeyStoreForTests();
  setShortcutRecordingActive(false);
  setSessionMruPanelState(null);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setShortcutRecordingActive(false);
  setSessionMruPanelState(null);
  resetSessionHotkeyStoreForTests();
  localStorage.clear();
  document.querySelectorAll(".overlay, .settings-page, .context-menu").forEach((n) => n.remove());
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
});

describe("session hotkey nav + SidebarSessionRow badges", () => {
  it("renders unchanged rows when modifier is not held (no badges, relative time kept)", () => {
    const { container } = renderWorkbench(["s1", "s2"]);
    expect(badgesIn(container)).toHaveLength(0);
    expect(container.querySelector(".tree-l3__time")).not.toBeNull();
  });

  it("shows numbered badges only after holding Meta for the delay and clears them immediately on Meta keyup", () => {
    const { container } = renderWorkbench(["s1", "s2", "s3"], {
      liveIds: ["s1", "s2", "s3"],
      currentId: "s1",
    });
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });

    // Not shown immediately or just before the delay expires.
    expect(badgesIn(container)).toHaveLength(0);
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS - 1);
    expect(badgesIn(container)).toHaveLength(0);

    // Shown once the full delay elapses.
    advanceBadgeDelay(1);
    const badges = badgesIn(container);
    expect(badges.map((b) => b.textContent)).toEqual(["⌘1", "⌘2", "⌘3"]);
    expect(screen.getAllByTitle("Switch to session 1").length).toBeGreaterThan(0);

    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });
    expect(badgesIn(container)).toHaveLength(0);
    expect(container.querySelector(".tree-l3__time")).not.toBeNull();
  });

  it("never shows badges for a brief Meta tap released before the delay elapses", () => {
    const { container } = renderWorkbench(["s1", "s2"]);
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS - 50);
    expect(badgesIn(container)).toHaveLength(0);

    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS * 2);
    expect(badgesIn(container)).toHaveLength(0);
  });

  it("cancels pending badge reveal when user performs another shortcut, modifier chord, click, or wheel scroll during the delay", () => {
    const { container, opened } = renderWorkbench(["s1", "s2", "s3"]);

    // 1. Non-digit shortcut (e.g. Cmd+C / repeated Cmd+Z) cancels reveal for the rest of the hold.
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    advanceBadgeDelay(100);
    const copy = key("keydown", { key: "c", code: "KeyC", metaKey: true });
    expect(copy.defaultPrevented).toBe(false);
    expect(opened).toEqual([]);
    key("keyup", { key: "c", code: "KeyC", metaKey: true });
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS * 2);
    expect(badgesIn(container)).toHaveLength(0);
    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });

    // 2. Adding Shift or Alt during the delay (e.g. Cmd+Shift+P) cancels reveal.
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    advanceBadgeDelay(80);
    key("keydown", { key: "Shift", code: "ShiftLeft", metaKey: true, shiftKey: true });
    key("keyup", { key: "Shift", code: "ShiftLeft", metaKey: true, shiftKey: false });
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS * 2);
    expect(badgesIn(container)).toHaveLength(0);
    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });

    // 3. Pressing Meta while Shift is already held cancels reveal.
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true, shiftKey: true });
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS * 2);
    expect(badgesIn(container)).toHaveLength(0);
    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false, shiftKey: false });

    // 4. Simultaneous Meta + Control chord (e.g. Cmd+Ctrl+F / Space) cancels reveal.
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    advanceBadgeDelay(60);
    key("keydown", { key: "Control", code: "ControlLeft", metaKey: true, ctrlKey: true });
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS * 2);
    expect(badgesIn(container)).toHaveLength(0);
    key("keyup", { key: "Control", code: "ControlLeft", metaKey: true, ctrlKey: false });
    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false, ctrlKey: false });

    // 5. Cmd+Click (pointerdown) during the delay cancels reveal.
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    advanceBadgeDelay(100);
    act(() => {
      window.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS * 2);
    expect(badgesIn(container)).toHaveLength(0);
    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });

    // 6. Cmd+Scroll (wheel) during the delay cancels reveal.
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    advanceBadgeDelay(100);
    act(() => {
      window.dispatchEvent(new Event("wheel", { bubbles: true }));
    });
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS * 2);
    expect(badgesIn(container)).toHaveLength(0);
    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });

    // 7. A fresh clean Meta hold afterwards reveals badges normally.
    holdMeta();
    expect(badgesIn(container)).toHaveLength(3);
    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });
  });

  it("keeps Cmd+1..9 switching immediate before the badge delay and does not flash badges on quick release", () => {
    const { container, opened } = renderWorkbench(["s1", "s2", "s3"], {
      currentId: "s1",
      liveIds: ["s1", "s2", "s3"],
    });
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    advanceBadgeDelay(50);
    expect(badgesIn(container)).toHaveLength(0);

    // Fast muscle-memory Cmd+2 switches immediately without flashing badges.
    const e = key("keydown", { key: "2", code: "Digit2", metaKey: true });
    expect(e.defaultPrevented).toBe(true);
    expect(opened).toEqual(["s2"]);
    expect(badgesIn(container)).toHaveLength(0);

    // Quick release leaves badges unseen.
    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS);
    expect(badgesIn(container)).toHaveLength(0);

    // If user keeps holding Meta past the delay after switching, badges do appear.
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    advanceBadgeDelay(100);
    key("keydown", { key: "3", code: "Digit3", metaKey: true });
    expect(opened).toEqual(["s2", "s3"]);
    expect(badgesIn(container)).toHaveLength(0);
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS - 100);
    expect(badgesIn(container)).toHaveLength(3);
    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });
  });

  it("does not reset the badge delay timer on OS key-repeat events or sidebar DOM mutations", async () => {
    const { container } = renderWorkbench(["s1", "s2"]);
    key("keydown", { key: "Control", code: "ControlLeft", ctrlKey: true, repeat: false });
    advanceBadgeDelay(200);
    expect(badgesIn(container)).toHaveLength(0);

    // Repeated Control keydowns (Windows/Linux) must not push back the reveal deadline.
    key("keydown", { key: "Control", code: "ControlLeft", ctrlKey: true, repeat: true });
    // Sidebar DOM mutation during the delay must not reveal badges early either.
    const extra = document.createElement("div");
    screen.getByTestId("sidebar").appendChild(extra);
    await awaitMutation();
    expect(badgesIn(container)).toHaveLength(0);

    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS - 230);
    expect(badgesIn(container).map((b) => b.textContent)).toEqual(["⌃1", "⌃2"]);
    key("keyup", { key: "Control", code: "ControlLeft", ctrlKey: false });
    expect(badgesIn(container)).toHaveLength(0);
  });

  it("cancels a pending badge timer on Escape, blur, visibilitychange, or modal opening", async () => {
    const { container } = renderWorkbench(["s1", "s2"]);

    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    advanceBadgeDelay(100);
    key("keydown", { key: "Escape", code: "Escape" });
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS * 2);
    expect(badgesIn(container)).toHaveLength(0);

    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    advanceBadgeDelay(100);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS * 2);
    expect(badgesIn(container)).toHaveLength(0);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    advanceBadgeDelay(100);
    const overlay = document.createElement("div");
    overlay.className = "overlay";
    document.body.appendChild(overlay);
    await awaitMutation();
    overlay.remove();
    advanceBadgeDelay(SESSION_HOTKEY_BADGE_DELAY_MS * 2);
    expect(badgesIn(container)).toHaveLength(0);
  });

  it("numbers visible rows sequentially 1,2,3… in visual order and keeps badge number === Cmd+number target", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `s${i + 1}`);
    localStorage.setItem(SESSION_MRU_STORAGE_KEY, JSON.stringify(["s5", "s4", "s2"]));
    const { container, opened } = renderWorkbench(ids, {
      liveIds: ids,
      currentId: "s2",
    });
    holdMeta();
    localStorage.setItem(SESSION_MRU_STORAGE_KEY, JSON.stringify(["s5", "s4", "s2"]));

    // 1. Visible rows carry consecutive badges 1..9 top-to-bottom; rows 10..12 have none.
    const visibleBadges = Array.from(
      container.querySelectorAll<HTMLElement>(".sidebar > .tree-l3[data-session-id]"),
    ).map((row) => ({
      id: row.getAttribute("data-session-id"),
      slot: row
        .querySelector<HTMLElement>('[data-testid="session-order-badge"]')
        ?.getAttribute("data-slot"),
    }));
    expect(visibleBadges).toEqual(
      ids.map((id, i) => ({ id, slot: i < 9 ? String(i + 1) : undefined })),
    );

    const expectedSlots = sessionNumberSlots(["s5", "s4", "s2"], ids, "s2", ids);
    expect(expectedSlots).toEqual(ids.slice(0, 9));

    // 2. Even after MRU/current shifts on each open, pressing Cmd+n opens the row showing badge n.
    let curId: string | null = "s2";
    for (let slot = 1; slot <= 9; slot++) {
      const rowWithBadge = container.querySelector<HTMLElement>(
        `.tree-l3[data-session-id]:has([data-testid="session-order-badge"][data-slot="${slot}"])`,
      );
      expect(rowWithBadge, `row with badge ${slot}`).not.toBeNull();
      expect(rowWithBadge!.getAttribute("data-session-id")).toBe(ids[slot - 1]);
      expect(rowWithBadge!.getAttribute("data-session-id")).toBe(expectedSlots[slot - 1]);
      const expectedId = rowWithBadge!.getAttribute("data-session-id")!;
      opened.length = 0;
      const e = key("keydown", {
        key: String(slot),
        code: `Digit${slot}`,
        metaKey: true,
      });
      expect(e.defaultPrevented).toBe(true);
      if (expectedId === curId) {
        expect(opened).toEqual([]);
      } else {
        expect(opened).toEqual([expectedId]);
      }
      curId = expectedId;
    }
  });

  it("gives slots only to live catalog rows so an archived row between live rows leaves no badge gap", () => {
    const { container } = render(
      <div className="workbench">
        <aside className="sidebar">
          <Row id="s1" />
          <Row id="arch" archived />
          <Row id="s2" />
          <Row id="s3" />
        </aside>
        <SessionHotkeyBadges />
      </div>,
    );
    act(() => {
      registerSessionHotkeyBridge({
        getCurrentId: () => "arch",
        getLiveIds: () => ["s1", "s2", "s3"],
        openById: () => {},
      });
    });
    holdMeta();
    expect(
      container.querySelector('[data-session-id="s1"] [data-testid="session-order-badge"]')?.getAttribute("data-slot"),
    ).toBe("1");
    expect(
      container.querySelector('[data-session-id="arch"] [data-testid="session-order-badge"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-session-id="s2"] [data-testid="session-order-badge"]')?.getAttribute("data-slot"),
    ).toBe("2");
    expect(
      container.querySelector('[data-session-id="s3"] [data-testid="session-order-badge"]')?.getAttribute("data-slot"),
    ).toBe("3");
  });

  it("skips rows being renamed so remaining visible badges stay consecutive", () => {
    const { container } = renderWorkbench(["s1", "s2", "s3", "s4"]);
    const s2Row = container.querySelector<HTMLElement>('[data-session-id="s2"]')!;
    act(() => {
      s2Row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    expect(s2Row.classList.contains("tree-l3--renaming")).toBe(true);

    holdMeta();
    expect(
      container.querySelector('[data-session-id="s1"] [data-testid="session-order-badge"]')?.getAttribute("data-slot"),
    ).toBe("1");
    expect(s2Row.querySelector('[data-testid="session-order-badge"]')).toBeNull();
    expect(
      container.querySelector('[data-session-id="s3"] [data-testid="session-order-badge"]')?.getAttribute("data-slot"),
    ).toBe("2");
    expect(
      container.querySelector('[data-session-id="s4"] [data-testid="session-order-badge"]')?.getAttribute("data-slot"),
    ).toBe("3");
  });

  it("skips archived orphan rows via data-archived so orphan badges never have gaps", () => {
    const { container } = render(
      <div className="workbench">
        <aside className="sidebar">
          <SidebarSessionRow {...rowProps("o1", "orphan")} />
          <SidebarSessionRow {...rowProps("o-arch", "orphan", true)} />
          <SidebarSessionRow {...rowProps("o2", "orphan")} />
        </aside>
        <SessionHotkeyBadges />
      </div>,
    );
    act(() => {
      registerSessionHotkeyBridge({
        getCurrentId: () => "o-arch",
        getLiveIds: () => ["o1", "o2"],
        openById: () => {},
      });
    });
    holdMeta();
    expect(
      container.querySelector('[data-session-id="o1"] [data-testid="session-order-badge"]')?.getAttribute("data-slot"),
    ).toBe("1");
    expect(
      container.querySelector('[data-session-id="o-arch"] [data-testid="session-order-badge"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-session-id="o2"] [data-testid="session-order-badge"]')?.getAttribute("data-slot"),
    ).toBe("2");
  });

  it("re-syncs badges when a folder expands via SidebarTreeReveal while Meta is held so badge n still matches Cmd+n", async () => {
    const opened: string[] = [];
    let current: string | null = "c1";
    registerSessionHotkeyBridge({
      getCurrentId: () => current,
      getLiveIds: () => ["a1", "a2", "c1"],
      openById: (id) => {
        opened.push(id);
        current = id;
      },
      isEnabled: () => true,
    });

    function Host({ folderOpen }: { folderOpen: boolean }) {
      return (
        <div className="workbench">
          <aside className="sidebar">
            <SidebarTreeReveal open={folderOpen}>
              <div className="tree-l3-list">
                <Row id="a1" />
                <Row id="a2" />
              </div>
            </SidebarTreeReveal>
            <Row id="c1" />
          </aside>
          <SessionHotkeyBadges />
        </div>
      );
    }

    const { container, rerender } = render(<Host folderOpen={false} />);
    holdMeta();
    // Collapsed folder renders nothing (or inert/aria-hidden); c1 is slot 1.
    expect(
      container.querySelector('[data-session-id="c1"] [data-testid="session-order-badge"]')?.getAttribute("data-slot"),
    ).toBe("1");

    // Expand folder while Meta stays held (SidebarTreeReveal locks height at 0 briefly).
    rerender(<Host folderOpen={true} />);
    await awaitMutation();

    const slotsNow = Array.from(container.querySelectorAll(".tree-l3[data-session-id]"))
      .map((el) => ({
        id: el.getAttribute("data-session-id"),
        slot: el.querySelector('[data-testid="session-order-badge"]')?.getAttribute("data-slot"),
      }));
    expect(slotsNow).toEqual([
      { id: "a1", slot: "1" },
      { id: "a2", slot: "2" },
      { id: "c1", slot: "3" },
    ]);
    expect(computeSessionHotkeySlots()).toEqual(["a1", "a2", "c1"]);

    key("keydown", { key: "1", code: "Digit1", metaKey: true });
    expect(opened).toEqual(["a1"]);
  });

  it("uses current → MRU → catalog order when the sidebar is hidden (no visible badges)", () => {
    const { opened } = renderWorkbench(["s1", "s2", "s3", "s4"], {
      currentId: "s3",
      liveIds: ["s1", "s2", "s3", "s4"],
    });
    localStorage.setItem(SESSION_MRU_STORAGE_KEY, JSON.stringify(["s2", "s1"]));
    screen.getByTestId("sidebar").classList.add("sidebar--collapsed");

    expect(computeSessionHotkeySlots()).toEqual(["s3", "s2", "s1", "s4"]);
    expect(key("keydown", { key: "2", code: "Digit2", metaKey: true }).defaultPrevented).toBe(true);
    expect(opened).toEqual(["s2"]);
  });

  it("opens slot 2 on Meta+2, prevents default, and updates MRU via bridge pipeline", () => {
    const { opened } = renderWorkbench(["s1", "s2", "s3"], {
      liveIds: ["s1", "s2", "s3"],
      currentId: "s1",
    });
    const e = key("keydown", { key: "2", code: "Digit2", metaKey: true });
    expect(e.defaultPrevented).toBe(true);
    expect(opened).toEqual(["s2"]);
  });

  it("supports Ctrl+1..9 on non-mac (Ctrl+number opens visual slot) and Numpad digits", () => {
    const { opened } = renderWorkbench(["s1", "s2", "s3"]);
    const e1 = key("keydown", { key: "3", code: "Digit3", ctrlKey: true });
    expect(e1.defaultPrevented).toBe(true);
    expect(opened).toEqual(["s3"]);

    const e2 = key("keydown", { key: "1", code: "Numpad1", metaKey: true });
    expect(e2.defaultPrevented).toBe(true);
    // With visible sidebar rows, slot 1 is the first row s1 (not current s3).
    expect(opened).toEqual(["s3", "s1"]);
  });

  it("never intercepts Cmd+0 (zoom reset), Shift+digit, Alt+digit, or plain typing", () => {
    const { opened } = renderWorkbench(["s1", "s2"]);
    const zero = key("keydown", { key: "0", code: "Digit0", metaKey: true });
    expect(zero.defaultPrevented).toBe(false);

    const shot = key("keydown", { key: "#", code: "Digit3", metaKey: true, shiftKey: true });
    expect(shot.defaultPrevented).toBe(false);

    const alt = key("keydown", { key: "1", code: "Digit1", metaKey: true, altKey: true });
    expect(alt.defaultPrevented).toBe(false);

    const plain = key("keydown", { key: "1", code: "Digit1" });
    expect(plain.defaultPrevented).toBe(false);

    expect(opened).toEqual([]);
  });

  it("leaves Cmd+C / Cmd+V untouched while Cmd is held and hides badges on release", () => {
    const { container, opened } = renderWorkbench(["s1", "s2"]);
    holdMeta();
    expect(badgesIn(container)).toHaveLength(2);

    const copy = key("keydown", { key: "c", code: "KeyC", metaKey: true });
    expect(copy.defaultPrevented).toBe(false);
    expect(opened).toEqual([]);
    expect(badgesIn(container)).toHaveLength(2);

    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });
    expect(badgesIn(container)).toHaveLength(0);
  });

  it("clears badges on window blur and on document visibilitychange hidden", () => {
    const { container } = renderWorkbench(["s1", "s2"]);
    holdMeta();
    expect(badgesIn(container)).toHaveLength(2);

    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(badgesIn(container)).toHaveLength(0);

    // While unfocused, Meta chords must not switch sessions.
    const meta1 = key("keydown", { key: "1", code: "Digit1", metaKey: true });
    expect(meta1.defaultPrevented).toBe(false);

    window.dispatchEvent(new Event("focus"));
    holdMeta();
    expect(badgesIn(container)).toHaveLength(2);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(badgesIn(container)).toHaveLength(0);
  });

  it("clears badges on Escape and when a keyup reports metaKey=false (swallowed keyup)", () => {
    const { container } = renderWorkbench(["s1", "s2"]);
    holdMeta();
    expect(badgesIn(container)).toHaveLength(2);
    key("keydown", { key: "Escape", code: "Escape" });
    expect(badgesIn(container)).toHaveLength(0);

    holdMeta();
    expect(badgesIn(container)).toHaveLength(2);
    key("keyup", { key: "Tab", code: "Tab", metaKey: false });
    expect(badgesIn(container)).toHaveLength(0);
  });

  it("suppresses badges and selection during shortcut recording, modals, and settings, and hides only badges when sidebar is hidden", () => {
    const { container, opened } = renderWorkbench(["s1", "s2"]);

    setShortcutRecordingActive(true);
    holdMeta();
    expect(badgesIn(container)).toHaveLength(0);
    expect(key("keydown", { key: "1", code: "Digit1", metaKey: true }).defaultPrevented).toBe(false);
    expect(opened).toEqual([]);
    setShortcutRecordingActive(false);

    // Modal overlay
    const overlay = document.createElement("div");
    overlay.className = "overlay";
    document.body.appendChild(overlay);
    holdMeta();
    expect(badgesIn(container)).toHaveLength(0);
    expect(key("keydown", { key: "1", code: "Digit1", metaKey: true }).defaultPrevented).toBe(false);
    overlay.remove();

    // Context menu
    const menu = document.createElement("div");
    menu.className = "menu-panel context-menu";
    document.body.appendChild(menu);
    expect(key("keydown", { key: "1", code: "Digit1", metaKey: true }).defaultPrevented).toBe(false);
    menu.remove();

    // Settings page
    const settings = document.createElement("div");
    settings.className = "settings-page";
    document.body.appendChild(settings);
    expect(key("keydown", { key: "1", code: "Digit1", metaKey: true }).defaultPrevented).toBe(false);
    settings.remove();

    // Collapsed sidebar: inline badges are hidden, but Cmd+number still selects sessions.
    const sidebar = screen.getByTestId("sidebar");
    sidebar.classList.add("sidebar--collapsed");
    holdMeta();
    expect(badgesIn(container)).toHaveLength(0);
    expect(key("keydown", { key: "2", code: "Digit2", metaKey: true }).defaultPrevented).toBe(true);
    expect(opened.length).toBeGreaterThan(0);
  });

  it("yields a number chord to an explicit user remap of a remappable action", () => {
    localStorage.setItem(
      "grok.shortcutRemap",
      JSON.stringify({ search: "mod+2" }),
    );
    const { opened } = renderWorkbench(["s1", "s2", "s3"]);
    const two = key("keydown", { key: "2", code: "Digit2", metaKey: true });
    expect(two.defaultPrevented).toBe(false);
    expect(opened).toEqual([]);

    const three = key("keydown", { key: "3", code: "Digit3", metaKey: true });
    expect(three.defaultPrevented).toBe(true);
    expect(opened).toEqual(["s3"]);
  });

  it("skips session rows inside collapsed (aria-hidden / inert) tree reveals", () => {
    const { container } = renderWorkbench(["s1", "s2", "s3"]);
    const hiddenWrap = document.createElement("div");
    hiddenWrap.className = "tree-reveal";
    hiddenWrap.setAttribute("aria-hidden", "true");
    hiddenWrap.inert = true;
    container.querySelector(".sidebar")!.appendChild(hiddenWrap);
    const row4 = document.createElement("div");
    row4.className = "tree-l3";
    row4.setAttribute("data-session-id", "s-hidden");
    hiddenWrap.appendChild(row4);

    holdMeta();
    expect(badgesIn(container).map((b) => b.dataset.slot)).toEqual(["1", "2", "3"]);
    expect(hiddenWrap.querySelector('[data-testid="session-order-badge"]')).toBeNull();
  });

  it("dispatches window fallback event when no session bridge is registered", () => {
    const seen: string[] = [];
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId: string }>).detail;
      seen.push(detail.sessionId);
    };
    window.addEventListener("grok:open-session-by-id", handler);
    try {
      renderWorkbench(["s1", "s2"], { withBridge: false, currentId: null });
      key("keydown", { key: "2", code: "Digit2", metaKey: true });
      expect(seen).toEqual(["s2"]);
    } finally {
      window.removeEventListener("grok:open-session-by-id", handler);
    }
  });

  it("shows no badge for archived rows even if present in slots", () => {
    const { container } = render(
      <div className="workbench">
        <aside className="sidebar">
          <Row id="live1" />
          <Row id="arch" archived />
        </aside>
        <SessionHotkeyBadges />
      </div>,
    );
    act(() => {
      registerSessionHotkeyBridge({
        getCurrentId: () => "arch",
        getLiveIds: () => ["live1", "arch"],
        openById: () => {},
      });
    });
    holdMeta();
    const archRow = container.querySelector('[data-session-id="arch"]')!;
    expect(archRow.querySelector('[data-testid="session-order-badge"]')).toBeNull();
  });

  it("never resurrects badges on visibilitychange visible or after closing a modal once suppressed", async () => {
    const { container, opened } = renderWorkbench(["s1", "s2", "s3"]);
    holdMeta();
    expect(badgesIn(container)).toHaveLength(3);

    // Hide + show visibility transition: badges must NOT come back without a fresh Meta press.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(badgesIn(container)).toHaveLength(0);
    // Passive DOM mutations (e.g. sidebar update) must not resurrect badges.
    const extra = document.createElement("div");
    screen.getByTestId("sidebar").appendChild(extra);
    await awaitMutation();
    expect(badgesIn(container)).toHaveLength(0);

    // Plain typing (metaKey: false) never triggers session switch.
    expect(key("keydown", { key: "2", code: "Digit2", metaKey: false }).defaultPrevented).toBe(false);
    expect(opened).toEqual([]);

    // Real Cmd+2 keydown after visibility restore DOES work (ground truth keydown).
    expect(key("keydown", { key: "2", code: "Digit2", metaKey: true }).defaultPrevented).toBe(true);
    expect(opened).toEqual(["s2"]);
    opened.length = 0;

    // Open modal while Meta held → suppressed clears held flags; even after removing modal,
    // badges do not resurrect from the DOM mutation without a fresh Meta press.
    holdMeta();
    expect(badgesIn(container)).toHaveLength(3);
    const overlay = document.createElement("div");
    overlay.className = "overlay";
    document.body.appendChild(overlay);
    await awaitMutation();
    expect(badgesIn(container)).toHaveLength(0);
    overlay.remove();
    await awaitMutation();
    expect(badgesIn(container)).toHaveLength(0);
    expect(opened).toEqual([]);
  });

  it("ignores Ctrl+Shift+Numpad digits (terminal/IME chords are never stolen)", () => {
    const { opened } = renderWorkbench(["s1", "s2", "s3"]);
    const e = key("keydown", { key: "2", code: "Numpad2", ctrlKey: true, shiftKey: true });
    expect(e.defaultPrevented).toBe(false);
    expect(opened).toEqual([]);
  });

  it("skips redundant openSession when pressing Cmd+1 while slot 1 is already the current session", () => {
    const { opened } = renderWorkbench(["s1", "s2"], {
      currentId: "s1",
      liveIds: ["s1", "s2"],
    });
    const e = key("keydown", { key: "1", code: "Digit1", metaKey: true });
    // Consumed (no digit typed into composer) but no redundant full reload.
    expect(e.defaultPrevented).toBe(true);
    expect(opened).toEqual([]);
  });

  it("supports MetaRight and ControlRight modifier holds and releases", () => {
    const { container } = renderWorkbench(["s1", "s2"]);
    holdMeta("MetaRight");
    expect(badgesIn(container)).toHaveLength(2);
    key("keyup", { key: "Meta", code: "MetaRight", metaKey: false });
    expect(badgesIn(container)).toHaveLength(0);

    key("keydown", { key: "Control", code: "ControlRight", ctrlKey: true });
    expect(badgesIn(container)).toHaveLength(0);
    advanceBadgeDelay();
    expect(badgesIn(container)).toHaveLength(2);
    key("keyup", { key: "Control", code: "ControlRight", ctrlKey: false });
    expect(badgesIn(container)).toHaveLength(0);
  });

  it("does not dispatch Tauri tray://open-session in the fallback path (single transport only)", async () => {
    const internals = { invoke: vi.fn() };
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = internals;
    try {
      const seen: string[] = [];
      const handler = (e: Event) => {
        seen.push((e as CustomEvent<{ sessionId: string }>).detail.sessionId);
      };
      window.addEventListener("grok:open-session-by-id", handler);
      try {
        renderWorkbench(["s1", "s2"], { withBridge: false, currentId: null });
        key("keydown", { key: "2", code: "Digit2", metaKey: true });
        expect(seen).toEqual(["s2"]);
        advanceBadgeDelay(20);
        expect(internals.invoke).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener("grok:open-session-by-id", handler);
      }
    } finally {
      delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    }
  });

  it("does not fall back to window event when bridge is disabled (secondary window)", () => {
    const seen: string[] = [];
    const handler = (e: Event) => {
      seen.push((e as CustomEvent<{ sessionId: string }>).detail.sessionId);
    };
    window.addEventListener("grok:open-session-by-id", handler);
    try {
      render(<SessionHotkeyBadges />);
      act(() => {
        registerSessionHotkeyBridge({
          getCurrentId: () => "s1",
          getLiveIds: () => ["s1", "s2"],
          openById: () => {},
          isEnabled: () => false,
        });
      });
      key("keydown", { key: "2", code: "Digit2", metaKey: true });
      expect(seen).toEqual([]);
    } finally {
      window.removeEventListener("grok:open-session-by-id", handler);
    }
  });
});

async function awaitMutation() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(30);
  });
}
