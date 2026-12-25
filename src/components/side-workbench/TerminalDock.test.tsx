/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emptyTerminalDockState,
  newTerminalDockTab,
  openTerminalDock,
  type TerminalDockState,
} from "@/lib/terminalDock";
import { resetTerminalDockStoreForTests } from "@/lib/terminalDockStore";
import { SideWorkbench } from "./SideWorkbench";
import { TerminalDock } from "./TerminalDock";
import {
  emptySideWorkbenchState,
  openSideTab,
  type SideWorkbenchState,
} from "@/lib/sideWorkbench";

const seenProps = vi.hoisted(
  () => new Map<string, { ownerKey: string | null; active: boolean }>(),
);

vi.mock("./TerminalTab", async () => {
  const React = await import("react");
  return {
    TerminalTab: ({
      tabId,
      ownerKey,
      active,
    }: {
      tabId: string;
      ownerKey?: string | null;
      active?: boolean;
    }) => {
      seenProps.set(tabId, { ownerKey: ownerKey ?? null, active: !!active });
      return React.createElement("div", {
        "data-testid": `mock-dock-term-${tabId}`,
      });
    },
  };
});

vi.mock("./FilesWorkspace", async () => {
  const React = await import("react");
  return {
    FilesWorkspace: ({ activePath }: { activePath?: string | null }) =>
      React.createElement(
        "div",
        { "data-testid": "mock-files" },
        activePath ?? "no-file",
      ),
  };
});

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

afterEach(() => {
  cleanup();
  seenProps.clear();
  resetTerminalDockStoreForTests();
});

describe("TerminalDock", () => {
  it("renders nothing until a host exists", () => {
    const { container } = render(
      <TerminalDock
        locale="en"
        state={emptyTerminalDockState()}
        activeScope="session:a"
        paneActive
        onClose={() => {}}
        onNewTab={() => {}}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onRestart={() => {}}
        onHeightChange={() => {}}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders scoped tabs, hides inactive hosts, and wires accessible actions", async () => {
    let state: TerminalDockState = openTerminalDock(
      emptyTerminalDockState(),
      "session:a",
      { projectPath: "/repo", sshAlias: null },
      () => "sd_a",
    );
    state = newTerminalDockTab(
      state,
      "session:a",
      { projectPath: "/repo", sshAlias: null },
      () => "sd_a2",
    );
    state = openTerminalDock(
      state,
      "session:b",
      { projectPath: "/other", sshAlias: null },
      () => "sd_b",
    );
    const onClose = vi.fn();
    const onNewTab = vi.fn();
    const onSelectTab = vi.fn();
    const onCloseTab = vi.fn();
    const onRestart = vi.fn();
    const onHeightChange = vi.fn();
    const { rerender } = render(
      <TerminalDock
        locale="en"
        state={state}
        activeScope="session:a"
        paneActive
        onClose={onClose}
        onNewTab={onNewTab}
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onRestart={onRestart}
        onHeightChange={onHeightChange}
      />,
    );
    await screen.findByTestId("mock-dock-term-sd_a");
    await screen.findByTestId("mock-dock-term-sd_a2");
    const hostA = screen
      .getByTestId("mock-dock-term-sd_a")
      .closest(".sw-dock-term__host") as HTMLElement;
    const hostA2 = screen
      .getByTestId("mock-dock-term-sd_a2")
      .closest(".sw-dock-term__host") as HTMLElement;
    const hostB = screen
      .getByTestId("mock-dock-term-sd_b")
      .closest(".sw-dock-term__host") as HTMLElement;
    expect(hostA.hidden).toBe(true);
    expect(hostA2.hidden).toBe(false);
    expect(hostB.hidden).toBe(true);
    expect(seenProps.get("sd_a")?.ownerKey).toBe("session:a");
    expect(seenProps.get("sd_a")?.active).toBe(false);
    expect(seenProps.get("sd_a2")?.active).toBe(true);

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0].textContent).toContain("Terminal 1");
    expect(tabs[1].textContent).toContain("Terminal 2");
    expect(tabs[0].getAttribute("aria-selected")).toBe("false");
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(tabs[0].getAttribute("title")).toBe("/repo");
    expect(screen.getByRole("button", { name: "Close Terminal 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New terminal" })).toBeTruthy();

    fireEvent.keyDown(tabs[1], { key: "ArrowLeft" });
    expect(onSelectTab).toHaveBeenCalledWith("session:a", "sd_a");
    expect(document.activeElement).toBe(tabs[0]);
    fireEvent.click(tabs[0]);
    expect(onSelectTab).toHaveBeenLastCalledWith("session:a", "sd_a");
    fireEvent.click(screen.getByTestId("terminal-dock-new-tab"));
    expect(onNewTab).toHaveBeenCalledWith("session:a");
    fireEvent.click(screen.getByTestId("terminal-dock-close-sd_a"));
    expect(onCloseTab).toHaveBeenCalledWith("session:a", "sd_a");
    fireEvent.click(screen.getByTestId("terminal-dock-restart"));
    expect(onRestart).toHaveBeenCalledWith("session:a");
    fireEvent.click(screen.getByTestId("terminal-dock-hide"));
    expect(onClose).toHaveBeenCalledOnce();

    rerender(
      <TerminalDock
        locale="en"
        state={state}
        activeScope="session:b"
        paneActive
        onClose={onClose}
        onNewTab={onNewTab}
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onRestart={onRestart}
        onHeightChange={onHeightChange}
      />,
    );
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(hostA.hidden).toBe(true);
    expect(hostA2.hidden).toBe(true);
    expect(hostB.hidden).toBe(false);

    rerender(
      <TerminalDock
        locale="en"
        state={{ ...state, open: false }}
        activeScope="session:b"
        paneActive
        onClose={onClose}
        onNewTab={onNewTab}
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onRestart={onRestart}
        onHeightChange={onHeightChange}
      />,
    );
    const dock = screen.getByTestId("terminal-dock");
    expect(dock.getAttribute("data-open")).toBe("false");
    expect((dock as HTMLElement).style.height).toBe("0px");
    // Host stays mounted while hidden so the shell survives.
    expect(screen.getByTestId("mock-dock-term-sd_a")).toBeTruthy();
  });
});

function SideWorkbenchHarness({
  onCloseSide = () => {},
}: {
  onCloseSide?: () => void;
} = {}) {
  const [state, setState] = useState<SideWorkbenchState>(
    emptySideWorkbenchState,
  );
  return (
    <SideWorkbench
      locale="en"
      sessionId="chat-1"
      projectPath="/repo"
      isGitProject
      state={state}
      onStateChange={setState}
      onCloseSide={onCloseSide}
      paneActive
    />
  );
}

describe("SideWorkbench terminal dock toggle", () => {
  it("toggles the dock and keeps all scoped tabs mounted while hidden", async () => {
    render(<SideWorkbenchHarness />);
    const toggle = screen.getByTestId("side-terminal-dock-toggle");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const dock = await screen.findByTestId("terminal-dock");
    expect(dock.getAttribute("data-open")).toBe("true");
    // With no other panel open the terminal fills the side workbench.
    expect(dock.getAttribute("data-fill")).toBe("true");
    expect(screen.getByTestId("side-workbench").getAttribute("data-terminal-only")).toBe(
      "true",
    );
    const rendered = await screen.findByTestId(/mock-dock-term-/);
    expect(rendered).toBeTruthy();
    const host = rendered.closest(".sw-dock-term__host") as HTMLElement;
    expect(host.dataset.terminalDockScope).toBe("session:chat-1");

    fireEvent.click(screen.getByTestId("terminal-dock-new-tab"));
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getAllByTestId(/mock-dock-term-/)).toHaveLength(2);
    expect(
      Array.from(document.querySelectorAll<HTMLElement>(".sw-dock-term__host"))
        .filter((node) => !node.hidden),
    ).toHaveLength(1);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getAllByRole("tab", { hidden: true })).toHaveLength(2);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByRole("tab")).toHaveLength(2);

    fireEvent.click(screen.getByTestId("terminal-dock-hide"));
    expect(screen.getByTestId("terminal-dock").getAttribute("data-open")).toBe(
      "false",
    );
    expect(screen.getAllByTestId(/mock-dock-term-/)).toHaveLength(2);
    expect(
      (document.querySelector(".sw-dock-term__body") as HTMLElement).hidden,
    ).toBe(true);
  });

  it("restarts the active tab, closes neighbors, and collapses after the last tab", async () => {
    const onCloseSide = vi.fn();
    render(<SideWorkbenchHarness onCloseSide={onCloseSide} />);
    fireEvent.click(screen.getByTestId("side-terminal-dock-toggle"));
    await screen.findByTestId(/mock-dock-term-/);
    const firstTab = screen.getByRole("tab", { name: "Terminal 1" });
    const firstId = firstTab.getAttribute("data-terminal-dock-tab-id")!;

    fireEvent.click(screen.getByTestId("terminal-dock-new-tab"));
    const secondTab = screen.getByRole("tab", { name: "Terminal 2" });
    const secondId = secondTab.getAttribute("data-terminal-dock-tab-id")!;
    fireEvent.click(firstTab);

    const oldActiveHost = document.querySelector(
      ".sw-dock-term__host:not([hidden])",
    ) as HTMLElement;
    const oldActiveId = oldActiveHost.dataset.terminalDockTabId!;
    expect(oldActiveId).toBe(firstId);
    fireEvent.click(screen.getByTestId("terminal-dock-restart"));
    expect(screen.queryByTestId(`mock-dock-term-${oldActiveId}`)).toBeNull();
    const restartedHost = document.querySelector(
      ".sw-dock-term__host:not([hidden])",
    ) as HTMLElement;
    const restartedId = restartedHost.dataset.terminalDockTabId!;
    expect(restartedId).not.toBe(oldActiveId);

    fireEvent.click(screen.getByTestId(`terminal-dock-close-${restartedId}`));
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "Terminal 1" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(
      (document.querySelector(".sw-dock-term__host:not([hidden])") as HTMLElement)
        .dataset.terminalDockTabId,
    ).toBe(secondId);

    fireEvent.click(screen.getByTestId(`terminal-dock-close-${secondId}`));
    expect(onCloseSide).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("terminal-dock")).toBeNull();
  });

  it("splits top/bottom with an open panel instead of replacing it", async () => {
    function FilesHarness() {
      const [state, setState] = useState<SideWorkbenchState>(() =>
        openSideTab(emptySideWorkbenchState(), "file", {
          path: "/repo/a.ts",
          name: "a.ts",
        }),
      );
      return (
        <SideWorkbench
          locale="en"
          sessionId="chat-1"
          projectPath="/repo"
          isGitProject
          state={state}
          onStateChange={setState}
          onCloseSide={() => {}}
          paneActive
        />
      );
    }
    render(<FilesHarness />);
    const content = document.querySelector(".sw__content") as HTMLElement;
    expect(content).toBeTruthy();
    fireEvent.click(screen.getByTestId("side-terminal-dock-toggle"));
    const dock = await screen.findByTestId("terminal-dock");
    expect(dock.getAttribute("data-open")).toBe("true");
    // The files panel stays mounted above the dock (top/bottom split).
    expect(dock.getAttribute("data-fill")).toBeNull();
    expect(screen.getByTestId("side-workbench").getAttribute("data-terminal-only")).toBeNull();
    expect(screen.getByTestId("side-tab-file").classList.contains("is-active")).toBe(
      true,
    );
    await screen.findByTestId(/mock-dock-term-/);
    expect(screen.getByTestId("mock-files").textContent).toBe("/repo/a.ts");
  });

  it("adds a tab from each picker's Terminal entry", async () => {
    render(<SideWorkbenchHarness />);
    fireEvent.click(await screen.findByTestId("side-picker-terminal"));
    const dock = await screen.findByTestId("terminal-dock");
    expect(dock.getAttribute("data-open")).toBe("true");
    expect(dock.getAttribute("data-fill")).toBe("true");
    expect(screen.queryByTestId("side-tab-terminal")).toBeNull();
    await screen.findByTestId(/mock-dock-term-/);
    expect(screen.getAllByRole("tab")).toHaveLength(1);

    fireEvent.click(screen.getByTestId("side-plus"));
    const menu = await screen.findByTestId("side-plus-menu");
    fireEvent.click(menu.querySelector('[data-testid="side-picker-terminal"]')!);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getAllByTestId(/mock-dock-term-/)).toHaveLength(2);
  });

  it("turns a full-height terminal into a top/bottom split when a panel opens", async () => {
    render(<SideWorkbenchHarness />);
    fireEvent.click(screen.getByTestId("side-terminal-dock-toggle"));
    const dock = await screen.findByTestId("terminal-dock");
    expect(dock.getAttribute("data-fill")).toBe("true");

    fireEvent.click(screen.getByTestId("side-plus"));
    const menu = await screen.findByTestId("side-plus-menu");
    fireEvent.click(menu.querySelector('[data-testid="side-picker-file"]')!);

    expect(
      screen.getByTestId("side-workbench").getAttribute("data-terminal-only"),
    ).toBeNull();
    expect(dock.getAttribute("data-open")).toBe("true");
    expect(dock.getAttribute("data-fill")).toBeNull();
    expect(screen.getByTestId("mock-files")).toBeTruthy();
    await screen.findByTestId(/mock-dock-term-/);
  });
});
