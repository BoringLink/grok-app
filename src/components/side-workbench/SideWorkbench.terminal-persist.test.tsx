/**
 * @vitest-environment jsdom
 *
 * Session switches change the active project. The Side Workbench must keep
 * the terminal tab mounted across that switch; unmounting TerminalTab kills
 * its PTY.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { useState } from "react";
import {
  emptySideWorkbenchState,
  openSideTab,
  type SideWorkbenchState,
} from "@/lib/sideWorkbench";
import { useSideWorkbenchProjectIsolation } from "@/hooks/useSideWorkbenchProjectIsolation";
import { SideWorkbench } from "./SideWorkbench";

const counters = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

vi.mock("./TerminalTab", async () => {
  const React = await import("react");
  return {
    TerminalTab: ({ tabId }: { tabId: string }) => {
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

function Harness({ projectId }: { projectId: string }) {
  const [state, setState] = useState<SideWorkbenchState>(() => {
    let next = openSideTab(emptySideWorkbenchState(), "file", {
      id: "file-a",
      path: "/A/a.ts",
      name: "a.ts",
    });
    next = openSideTab(next, "terminal", { id: "term-1" });
    return next;
  });
  useSideWorkbenchProjectIsolation(projectId, state, setState);
  return (
    <SideWorkbench
      locale="en"
      state={state}
      onStateChange={setState}
      onCloseSide={() => undefined}
      isGitProject={false}
      projectPath="/A"
    />
  );
}

describe("SideWorkbench terminal persistence", () => {
  it("keeps the mounted terminal when the active project changes", async () => {
    counters.mounts = 0;
    counters.unmounts = 0;
    const view = render(<Harness projectId="proj-a" />);
    await screen.findByTestId("mock-terminal-term-1");
    expect(counters.mounts).toBe(1);

    view.rerender(<Harness projectId="proj-b" />);
    expect(screen.getByTestId("mock-terminal-term-1")).toBeTruthy();
    expect(counters.unmounts).toBe(0);
    expect(counters.mounts).toBe(1);
  });
});
