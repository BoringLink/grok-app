/**
 * @vitest-environment jsdom
 *
 * Switching chat sessions must not unmount another session's terminal (that
 * kills its PTY), and must not show that terminal in the new session's strip.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { useState } from "react";
import {
  closeSessionTerminalTabs,
  emptySideWorkbenchState,
  openSideTab,
  terminalScopeKey,
  type SideWorkbenchState,
} from "@/lib/sideWorkbench";
import { useSideWorkbenchProjectIsolation } from "@/hooks/useSideWorkbenchProjectIsolation";
import { SideWorkbench } from "./SideWorkbench";

const counters = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));
const propsSeen = vi.hoisted(() => ({
  byTab: new Map<string, { projectPath: string | null; ownerKey: string | null }>(),
}));

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

vi.mock("./TerminalTab", async () => {
  const React = await import("react");
  return {
    TerminalTab: ({
      tabId,
      ownerKey,
      projectPath,
    }: {
      tabId: string;
      ownerKey?: string | null;
      projectPath?: string | null;
    }) => {
      propsSeen.byTab.set(tabId, {
        projectPath: projectPath ?? null,
        ownerKey: ownerKey ?? null,
      });
      React.useEffect(() => {
        counters.mounts += 1;
        return () => {
          counters.unmounts += 1;
        };
      }, []);
      return React.createElement("div", {
        "data-testid": `mock-terminal-${tabId}`,
      });
    },
  };
});

const SCOPE_A = terminalScopeKey({ sessionId: "session-a" });

type HarnessProps = {
  projectId: string;
  projectPath: string;
  sessionId: string | null;
};

function Harness({ projectId, projectPath, sessionId }: HarnessProps) {
  const [state, setState] = useState<SideWorkbenchState>(() => {
    let next = openSideTab(emptySideWorkbenchState(), "file", {
      id: "file-a",
      path: "/A/a.ts",
      name: "a.ts",
    });
    next = openSideTab(next, "terminal", { id: "term-a", ownerKey: SCOPE_A });
    return next;
  });
  useSideWorkbenchProjectIsolation(
    projectId,
    terminalScopeKey({ sessionId, projectPath }),
    state,
    setState,
  );
  return (
    <SideWorkbench
      locale="en"
      sessionId={sessionId}
      state={state}
      onStateChange={setState}
      onCloseSide={() => undefined}
      isGitProject={false}
      projectPath={projectPath}
    />
  );
}

describe("SideWorkbench terminal session scope", () => {
  it("keeps the PTY mounted and hides the terminal in another session", async () => {
    counters.mounts = 0;
    counters.unmounts = 0;
    const view = render(
      <Harness projectId="proj-a" projectPath="/A" sessionId="session-a" />,
    );
    await screen.findByTestId("mock-terminal-term-a");
    expect(counters.mounts).toBe(1);
    expect(screen.queryByTestId("side-tab-terminal")).toBeTruthy();
    expect(propsSeen.byTab.get("term-a")?.projectPath).toBe("/A");
    expect(propsSeen.byTab.get("term-a")?.ownerKey).toBe(SCOPE_A);

    view.rerender(
      <Harness projectId="proj-b" projectPath="/B" sessionId="session-b" />,
    );
    // Still mounted (no PTY kill) but out of session B's strip.
    expect(screen.getByTestId("mock-terminal-term-a")).toBeTruthy();
    expect(counters.unmounts).toBe(0);
    expect(counters.mounts).toBe(1);
    expect(screen.queryByTestId("side-tab-terminal")).toBeNull();
    const host = view.container.querySelector('[data-side-tab-id="term-a"]');
    expect(host?.hasAttribute("hidden")).toBe(true);
    // Never hand the hidden shell session B's project path.
    expect(propsSeen.byTab.get("term-a")?.projectPath).toBeNull();

    view.rerender(
      <Harness projectId="proj-a" projectPath="/A" sessionId="session-a" />,
    );
    expect(screen.queryByTestId("side-tab-terminal")).toBeTruthy();
    const back = view.container.querySelector('[data-side-tab-id="term-a"]');
    expect(back?.hasAttribute("hidden")).toBe(false);
    expect(counters.unmounts).toBe(0);
  });

  it("unmounts (kills) only the ending session's shells", async () => {
    counters.mounts = 0;
    counters.unmounts = 0;
    const scopeA = terminalScopeKey({ sessionId: "session-a" });
    const scopeB = terminalScopeKey({ sessionId: "session-b" });
    let state = openSideTab(emptySideWorkbenchState(), "terminal", {
      id: "term-a",
      ownerKey: scopeA,
    });
    state = openSideTab(state, "terminal", { id: "term-b", ownerKey: scopeB });

    const view = render(
      <SideWorkbench
        locale="en"
        sessionId="session-b"
        state={state}
        onStateChange={() => undefined}
        onCloseSide={() => undefined}
        isGitProject={false}
        projectPath="/B"
      />,
    );
    await screen.findByTestId("mock-terminal-term-b");
    // Scope queries to this render: RTL auto-cleanup is off in this file.
    const host = (id: string) =>
      view.container.querySelector(`[data-side-tab-id="${id}"]`);
    expect(host("term-a")).toBeTruthy();
    expect(host("term-b")).toBeTruthy();
    expect(counters.mounts).toBe(2);

    // Session A is deleted/archived: its tab leaves state, so its terminal
    // unmounts and TerminalTab's cleanup kills the PTY.
    view.rerender(
      <SideWorkbench
        locale="en"
        sessionId="session-b"
        state={closeSessionTerminalTabs(state, ["session-a"])}
        onStateChange={() => undefined}
        onCloseSide={() => undefined}
        isGitProject={false}
        projectPath="/B"
      />,
    );
    expect(host("term-a")).toBeNull();
    expect(host("term-b")).toBeTruthy();
    expect(counters.unmounts).toBe(1);
    view.unmount();
  });
});
