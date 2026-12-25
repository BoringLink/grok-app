/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import "@/test/jsdomStubs";
import { act, cleanup, render, screen } from "@testing-library/react";
import { SidebarSessionRow, type SidebarSessionRowLabels } from "@/components/SidebarSessionRow";
import { SessionHotkeyBadges } from "@/components/SessionHotkeyBadges";
import { setShortcutRecordingActive } from "@/lib/shortcutRemap";
import { SESSION_MRU_STORAGE_KEY } from "@/lib/sessionMru";
import { setSessionMruPanelState } from "@/lib/sessionMruPanelStore";
import { sessionNumberSlots } from "@/lib/sessionHotkeys";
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

function Row({ id, title = id, archived = false }: { id: string; title?: string; archived?: boolean }) {
  return (
    <SidebarSessionRow
      session={{ id, title, archived, updatedAt: "2026-12-25T10:00:00Z" }}
      variant="project"
      active={false}
      working={false}
      unread={false}
      checked={false}
      selectMode={false}
      muted={false}
      noteTitle={null}
      worktreeBadge={null}
      labels={labels}
      locale="en"
      showRelativeTime
      onOpen={vi.fn()}
      onContextMenu={vi.fn()}
      onToggleSelect={vi.fn()}
      onPin={vi.fn()}
      onArchive={vi.fn()}
      onMenu={vi.fn()}
      onRename={vi.fn()}
    />
  );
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

function badgesIn(container: HTMLElement) {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[data-testid="session-order-badge"]'),
  );
}

beforeEach(() => {
  localStorage.clear();
  resetSessionHotkeyStoreForTests();
  setShortcutRecordingActive(false);
  setSessionMruPanelState(null);
});

afterEach(() => {
  cleanup();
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

  it("shows numbered badges on Meta hold and clears them on Meta keyup", () => {
    const { container } = renderWorkbench(["s1", "s2", "s3"], {
      liveIds: ["s1", "s2", "s3"],
      currentId: "s1",
    });
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });

    const badges = badgesIn(container);
    expect(badges.map((b) => b.textContent)).toEqual(["⌘1", "⌘2", "⌘3"]);
    expect(screen.getAllByLabelText("Switch to session 1").length).toBeGreaterThan(0);

    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });
    expect(badgesIn(container)).toHaveLength(0);
    expect(container.querySelector(".tree-l3__time")).not.toBeNull();
  });

  it("keeps badge number === Cmd+number target for every badged row", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `s${i + 1}`);
    localStorage.setItem(SESSION_MRU_STORAGE_KEY, JSON.stringify(["s5", "s4", "s2"]));
    const { container, opened } = renderWorkbench(ids, {
      liveIds: ids,
      currentId: "s2",
    });
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });

    // 1. Static rendering matches the shared pure slot function exactly.
    const expectedSlots = sessionNumberSlots(
      ["s5", "s4", "s2"],
      ids,
      "s2",
      ids,
    );
    const badgeBySlot = new Map<number, string>();
    container
      .querySelectorAll<HTMLElement>(".tree-l3[data-session-id]")
      .forEach((row) => {
        const slotAttr = row
          .querySelector<HTMLElement>('[data-testid="session-order-badge"]')
          ?.getAttribute("data-slot");
        if (!slotAttr) return;
        const slot = Number(slotAttr);
        expect(row.getAttribute("data-session-id")).toBe(expectedSlots[slot - 1]);
        expect(badgeBySlot.has(slot)).toBe(false);
        badgeBySlot.set(slot, row.getAttribute("data-session-id")!);
      });
    expect(badgeBySlot.size).toBe(9);

    // 2. Even after MRU/current shifts on each open, the badge currently on a row
    //    always matches what pressing that slot opens right now.
    for (let slot = 1; slot <= 9; slot++) {
      const rowWithBadge = container.querySelector<HTMLElement>(
        `.tree-l3[data-session-id]:has([data-testid="session-order-badge"][data-slot="${slot}"])`,
      );
      expect(rowWithBadge, `row with badge ${slot}`).not.toBeNull();
      const expectedId = rowWithBadge!.getAttribute("data-session-id")!;
      opened.length = 0;
      const e = key("keydown", {
        key: String(slot),
        code: `Digit${slot}`,
        metaKey: true,
      });
      expect(e.defaultPrevented).toBe(true);
      expect(opened).toEqual([expectedId]);
    }
  });

  it("opens slot 2 on Meta+2, prevents default, and updates MRU", () => {
    const { opened } = renderWorkbench(["s1", "s2", "s3"], {
      liveIds: ["s1", "s2", "s3"],
      currentId: "s1",
    });
    const e = key("keydown", { key: "2", code: "Digit2", metaKey: true });
    expect(e.defaultPrevented).toBe(true);
    expect(opened).toEqual(["s2"]);
    expect(JSON.parse(localStorage.getItem(SESSION_MRU_STORAGE_KEY) ?? "[]")[0]).toBe("s2");
  });

  it("supports Ctrl+1..9 on non-mac (Ctrl+number opens slot) and Numpad digits", () => {
    const { opened } = renderWorkbench(["s1", "s2", "s3"]);
    const e1 = key("keydown", { key: "3", code: "Digit3", ctrlKey: true });
    expect(e1.defaultPrevented).toBe(true);
    expect(opened).toEqual(["s3"]);

    const e2 = key("keydown", { key: "1", code: "Numpad1", metaKey: true });
    expect(e2.defaultPrevented).toBe(true);
    // After opening s3, s3 is current/MRU-top so slot 1 points at s3.
    expect(opened).toEqual(["s3", "s3"]);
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
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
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
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    expect(badgesIn(container)).toHaveLength(2);

    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(badgesIn(container)).toHaveLength(0);

    // While unfocused, Meta chords must not switch sessions.
    const meta1 = key("keydown", { key: "1", code: "Digit1", metaKey: true });
    expect(meta1.defaultPrevented).toBe(false);

    window.dispatchEvent(new Event("focus"));
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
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
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    expect(badgesIn(container)).toHaveLength(2);
    key("keydown", { key: "Escape", code: "Escape" });
    expect(badgesIn(container)).toHaveLength(0);

    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    expect(badgesIn(container)).toHaveLength(2);
    key("keyup", { key: "Tab", code: "Tab", metaKey: false });
    expect(badgesIn(container)).toHaveLength(0);
  });

  it("suppresses badges and selection during shortcut recording, modals, settings, and hidden sidebar", () => {
    const { container, opened } = renderWorkbench(["s1", "s2"]);

    setShortcutRecordingActive(true);
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    expect(badgesIn(container)).toHaveLength(0);
    expect(key("keydown", { key: "1", code: "Digit1", metaKey: true }).defaultPrevented).toBe(false);
    expect(opened).toEqual([]);
    setShortcutRecordingActive(false);

    // Modal overlay
    const overlay = document.createElement("div");
    overlay.className = "overlay";
    document.body.appendChild(overlay);
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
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

    // Collapsed sidebar
    const sidebar = screen.getByTestId("sidebar");
    sidebar.classList.add("sidebar--collapsed");
    expect(key("keydown", { key: "1", code: "Digit1", metaKey: true }).defaultPrevented).toBe(false);
    expect(opened).toEqual([]);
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

    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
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
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true });
    const archRow = container.querySelector('[data-session-id="arch"]')!;
    expect(archRow.querySelector('[data-testid="session-order-badge"]')).toBeNull();
  });
});
