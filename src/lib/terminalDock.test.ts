// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  TERMINAL_DOCK_HEIGHT_DEFAULT,
  TERMINAL_DOCK_HEIGHT_MIN,
  TERMINAL_DOCK_HEIGHT_STORAGE_KEY,
  adoptTerminalDockScope,
  clampTerminalDockHeight,
  closeTerminalDock,
  closeTerminalDockTab,
  emptyTerminalDockState,
  loadTerminalDockHeight,
  newTerminalDockTab,
  openTerminalDock,
  removeTerminalDockScopes,
  resolveFocusedTerminalDockClose,
  saveTerminalDockHeight,
  selectTerminalDockTab,
  setTerminalDockHeight,
  syncTerminalDockScopeMeta,
} from "./terminalDock";

function memoryStorage() {
  const data: Record<string, string> = {};
  return {
    data,
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
  };
}

const meta = { projectPath: "/repo", sshAlias: null };

describe("terminalDock pure model", () => {
  it("clamps and persists height", () => {
    expect(clampTerminalDockHeight(10)).toBe(TERMINAL_DOCK_HEIGHT_MIN);
    expect(clampTerminalDockHeight(400, 300)).toBe(300);
    // A cap below the nominal minimum shrinks to the cap.
    expect(clampTerminalDockHeight(400, 90)).toBe(90);
    expect(clampTerminalDockHeight(Number.NaN)).toBe(
      TERMINAL_DOCK_HEIGHT_DEFAULT,
    );
    const storage = memoryStorage();
    expect(loadTerminalDockHeight(storage)).toBe(TERMINAL_DOCK_HEIGHT_DEFAULT);
    saveTerminalDockHeight(320, storage);
    expect(storage.data[TERMINAL_DOCK_HEIGHT_STORAGE_KEY]).toBe("320");
    expect(loadTerminalDockHeight(storage)).toBe(320);
  });

  it("creates ordered tabs per scope and keeps them across hide/show", () => {
    let s = emptyTerminalDockState();
    let seq = 0;
    const makeId = () => `sd_${++seq}`;
    s = openTerminalDock(s, "session:a", meta, makeId);
    expect(s.open).toBe(true);
    s = newTerminalDockTab(s, "session:a", meta, makeId);
    expect(s.scopes["session:a"]).toEqual({
      tabs: [
        { tabId: "sd_1", projectPath: "/repo", sshAlias: null },
        { tabId: "sd_2", projectPath: "/repo", sshAlias: null },
      ],
      activeTabId: "sd_2",
    });
    s = closeTerminalDock(s);
    expect(s.open).toBe(false);
    expect(s.scopes["session:a"]?.tabs.map((tab) => tab.tabId)).toEqual([
      "sd_1",
      "sd_2",
    ]);
    s = openTerminalDock(s, "session:a", meta, makeId);
    expect(s.open).toBe(true);
    expect(s.scopes["session:a"]?.activeTabId).toBe("sd_2");
    expect(seq).toBe(2);
  });

  it("opens independent terminal sets for each chat scope", () => {
    let s = emptyTerminalDockState();
    let seq = 0;
    const makeId = () => `sd_${++seq}`;
    s = openTerminalDock(s, "session:a", meta, makeId);
    expect(s.open).toBe(true);
    s = closeTerminalDock(s);
    expect(s.open).toBe(false);
    s = openTerminalDock(s, "session:b", { projectPath: "/other", sshAlias: "h" }, makeId);
    expect(s.scopes["session:a"]?.tabs[0].tabId).toBe("sd_1");
    expect(s.scopes["session:b"]).toEqual({
      tabs: [{ tabId: "sd_2", projectPath: "/other", sshAlias: "h" }],
      activeTabId: "sd_2",
    });

    s = openTerminalDock(s, "session:c", meta, makeId);
    expect(s.open).toBe(true);
    expect(s.scopes["session:c"]?.tabs[0].tabId).toBe("sd_3");
  });

  it("selects tabs and activates the next tab when closing the active one", () => {
    let s = openTerminalDock(
      emptyTerminalDockState(),
      "session:a",
      meta,
      () => "sd_1",
    );
    s = newTerminalDockTab(s, "session:a", meta, () => "sd_2");
    s = newTerminalDockTab(s, "session:a", meta, () => "sd_3");

    s = closeTerminalDock(s);
    s = selectTerminalDockTab(s, "session:a", "sd_1");
    expect(s.open).toBe(true);
    expect(s.scopes["session:a"]?.activeTabId).toBe("sd_1");
    s = closeTerminalDockTab(s, "session:a", "sd_1");
    expect(s.scopes["session:a"]?.tabs.map((tab) => tab.tabId)).toEqual([
      "sd_2",
      "sd_3",
    ]);
    expect(s.scopes["session:a"]?.activeTabId).toBe("sd_2");

    s = closeTerminalDockTab(s, "session:a", "sd_2");
    expect(s.scopes["session:a"]?.activeTabId).toBe("sd_3");
  });

  it("activates the previous tab when closing the last tab in the strip", () => {
    let s = openTerminalDock(
      emptyTerminalDockState(),
      "session:a",
      meta,
      () => "sd_1",
    );
    s = newTerminalDockTab(s, "session:a", meta, () => "sd_2");
    s = closeTerminalDockTab(s, "session:a", "sd_2");
    expect(s.scopes["session:a"]?.activeTabId).toBe("sd_1");
    expect(s.open).toBe(true);
  });

  it("removes all tabs for deleted scopes", () => {
    let s = openTerminalDock(
      emptyTerminalDockState(),
      "session:a",
      meta,
      () => "sd_1",
    );
    s = newTerminalDockTab(s, "session:a", meta, () => "sd_2");
    s = openTerminalDock(
      s,
      "session:b",
      { projectPath: "/other", sshAlias: "h" },
      () => "sd_3",
    );
    s = selectTerminalDockTab(s, "session:a", "sd_1");

    s = removeTerminalDockScopes(s, ["session:a", "session:missing"]);
    expect(s.scopes["session:a"]).toBeUndefined();
    expect(s.scopes["session:b"]?.tabs[0].tabId).toBe("sd_3");
  });

  it("syncs metadata across a scope without touching live tab ids", () => {
    let s = openTerminalDock(
      emptyTerminalDockState(),
      "session:a",
      meta,
      () => "sd_1",
    );
    s = newTerminalDockTab(s, "session:a", meta, () => "sd_2");
    s = syncTerminalDockScopeMeta(s, "session:a", {
      projectPath: "/repo/worktree",
      sshAlias: "remote",
    });
    expect(s.scopes["session:a"]).toEqual({
      tabs: [
        { tabId: "sd_1", projectPath: "/repo/worktree", sshAlias: "remote" },
        { tabId: "sd_2", projectPath: "/repo/worktree", sshAlias: "remote" },
      ],
      activeTabId: "sd_2",
    });
    // Unknown scope is not materialized by a metadata sync.
    const same = syncTerminalDockScopeMeta(s, "session:missing", meta);
    expect(same).toBe(s);
  });

  it("removes the scope and closes the dock when its last tab is closed", () => {
    const s = openTerminalDock(
      emptyTerminalDockState(),
      "draft:/repo",
      meta,
      () => "sd_1",
    );
    const closed = closeTerminalDockTab(s, "draft:/repo", "sd_1");
    expect(closed.open).toBe(false);
    expect(closed.scopes["draft:/repo"]).toBeUndefined();
  });

  it("closes the dock when the active chat is deleted", () => {
    let s = openTerminalDock(emptyTerminalDockState(), "session:a", meta, () => "sd_a");
    s = openTerminalDock(s, "session:b", meta, () => "sd_b");

    const withoutOtherChat = removeTerminalDockScopes(
      s,
      ["session:b"],
      "session:a",
    );
    expect(withoutOtherChat.open).toBe(true);
    expect(withoutOtherChat.scopes["session:a"]).toBeTruthy();

    const withoutActiveChat = removeTerminalDockScopes(
      s,
      ["session:a"],
      "session:a",
    );
    expect(withoutActiveChat.open).toBe(false);
    expect(withoutActiveChat.scopes["session:a"]).toBeUndefined();
  });

  it("moves draft tabs onto the materialized session scope", () => {
    let s = openTerminalDock(
      emptyTerminalDockState(),
      "draft:/repo",
      meta,
      () => "sd_1",
    );
    s = newTerminalDockTab(s, "draft:/repo", meta, () => "sd_2");
    s = selectTerminalDockTab(s, "draft:/repo", "sd_1");
    const adopted = adoptTerminalDockScope(s, "draft:/repo", "session:new");
    expect(adopted.open).toBe(true);
    expect(adopted.scopes["draft:/repo"]).toBeUndefined();
    expect(adopted.scopes["session:new"]).toEqual({
      tabs: [
        { tabId: "sd_1", projectPath: "/repo", sshAlias: null },
        { tabId: "sd_2", projectPath: "/repo", sshAlias: null },
      ],
      activeTabId: "sd_1",
    });
    // Missing source scope is a no-op.
    expect(adoptTerminalDockScope(adopted, "draft:missing", "session:x")).toBe(
      adopted,
    );
  });

  it("adds the first picker tab without creating an extra shell", () => {
    const s = newTerminalDockTab(
      emptyTerminalDockState(),
      "session:a",
      meta,
      () => "sd_1",
    );
    expect(s.open).toBe(true);
    expect(s.scopes["session:a"]?.tabs).toHaveLength(1);
    expect(s.scopes["session:a"]?.activeTabId).toBe("sd_1");
  });

  it("clamps height updates", () => {
    const s = setTerminalDockHeight(emptyTerminalDockState(), 999, 300);
    expect(s.height).toBe(300);
  });

  it("resolves ⌘W target from DOM focus inside the current scope's visible dock", () => {
    let s = openTerminalDock(emptyTerminalDockState(), "session:a", meta, () => "t1");
    s = newTerminalDockTab(s, "session:a", meta, () => "t2");
    document.body.innerHTML =
      '<div class="sw-dock-term" data-open="true">' +
      '<div class="bar"><button id="chrome" type="button">x</button></div>' +
      '<div data-terminal-dock-scope="session:b"><textarea id="other"></textarea></div>' +
      '<div data-terminal-dock-scope="session:a"><textarea id="cur"></textarea></div>' +
      "</div>" +
      '<input id="outside" />';
    const focus = (id: string) =>
      (document.getElementById(id) as HTMLElement).focus();

    focus("cur");
    expect(resolveFocusedTerminalDockClose(s, "session:a", false)).toEqual({
      tabId: "t2",
      collapseAside: false,
    });
    expect(resolveFocusedTerminalDockClose(s, "session:a", true)).toEqual({
      tabId: "t2",
      collapseAside: false,
    });

    focus("chrome");
    expect(resolveFocusedTerminalDockClose(s, "session:a", true)).toEqual({
      tabId: "t2",
      collapseAside: false,
    });

    focus("outside");
    expect(resolveFocusedTerminalDockClose(s, "session:a", false)).toBeNull();

    focus("other");
    expect(resolveFocusedTerminalDockClose(s, "session:a", false)).toBeNull();

    focus("cur");
    (document.getElementById("cur")?.closest("[data-terminal-dock-scope]") as HTMLElement)
      .setAttribute("hidden", "");
    expect(resolveFocusedTerminalDockClose(s, "session:a", false)).toBeNull();

    s = closeTerminalDockTab(s, "session:a", "t2");
    (document.getElementById("cur")?.closest("[data-terminal-dock-scope]") as HTMLElement)
      .removeAttribute("hidden");
    focus("cur");
    expect(resolveFocusedTerminalDockClose(s, "session:a", false)).toEqual({
      tabId: "t1",
      collapseAside: true,
    });
    expect(resolveFocusedTerminalDockClose(s, "session:a", true)?.collapseAside).toBe(false);
    expect(resolveFocusedTerminalDockClose(closeTerminalDock(s), "session:a", false)).toBeNull();

    (document.querySelector(".sw-dock-term") as HTMLElement).dataset.open = "false";
    expect(resolveFocusedTerminalDockClose(s, "session:a", false)).toBeNull();
  });
});
