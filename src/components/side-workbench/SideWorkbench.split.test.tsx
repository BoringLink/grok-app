/** @vitest-environment jsdom */
/**
 * Dynamic split layout: squeezable panels share the side pane with a draggable
 * divider; browser/terminal stay full-width and close any active split.
 */
import "@/test/jsdomStubs";
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emptySideWorkbenchState,
  openSideTab,
  setActiveSideTab,
  type SideWorkbenchState,
} from "@/lib/sideWorkbench";
import { SideWorkbench } from "./SideWorkbench";

vi.mock("./FilesWorkspace", async () => {
  const React = await import("react");
  return {
    FilesWorkspace: ({
      activePath,
      treeVisible,
    }: {
      activePath?: string | null;
      treeVisible?: boolean;
    }) =>
      React.createElement(
        "div",
        { "data-testid": "mock-files", "data-path": activePath ?? "", "data-tree": String(!!treeVisible) },
        activePath ?? "no-file",
      ),
  };
});

vi.mock("./TasksTab", async () => {
  const React = await import("react");
  return {
    TasksTab: () => React.createElement("div", { "data-testid": "mock-tasks" }, "tasks"),
  };
});

vi.mock("./SkillsTab", async () => {
  const React = await import("react");
  return {
    SkillsTab: () => React.createElement("div", { "data-testid": "mock-skills" }, "skills"),
  };
});

vi.mock("./ReviewTab", async () => {
  const React = await import("react");
  return {
    ReviewTab: () => React.createElement("div", { "data-testid": "mock-review" }, "review"),
  };
});

vi.mock("./PlanTab", async () => {
  const React = await import("react");
  return {
    PlanTab: () => React.createElement("div", { "data-testid": "mock-plan" }, "plan"),
  };
});

vi.mock("./SideTabBody", async () => {
  const React = await import("react");
  return {
    SideTabBody: ({ tab }: { tab: { kind: string } }) =>
      React.createElement(
        "div",
        { "data-testid": `mock-persist-${tab.kind}` },
        tab.kind,
      ),
  };
});

vi.mock("@/hooks/useSubagents", () => ({
  useSubagents: () => [],
}));

function Harness({ initial }: { initial: SideWorkbenchState }) {
  const [state, setState] = useState(initial);
  return (
    <SideWorkbench
      locale="en"
      sessionId="chat-1"
      projectPath="/repo"
      isGitProject={false}
      state={state}
      onStateChange={setState}
      onCloseSide={() => {}}
      paneActive
    />
  );
}

function fourTabState(active: "tasks" | "browser" = "tasks") {
  let state = emptySideWorkbenchState();
  state = openSideTab(state, "file", {
    id: "f1",
    path: "/repo/a.ts",
    name: "a.ts",
  });
  state = openSideTab(state, "tasks", { id: "t1" });
  state = openSideTab(state, "browser", {
    id: "b1",
    url: "https://example.com",
  });
  return setActiveSideTab(state, active === "tasks" ? "t1" : "b1");
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("SideWorkbench dynamic split layout", () => {
  it("splits files and tasks, resizes, swaps panes and closes for browser", () => {
    render(<Harness initial={fourTabState()} />);

    const splitButton = screen.getByTestId("side-split-button");
    fireEvent.click(splitButton);
    const menu = screen.getByTestId("side-split-menu");
    expect(menu.textContent).toContain("Open beside");
    // Browser is never offered: it must not be squeezed.
    expect(screen.queryByTestId("side-split-pick-browser")).toBeNull();
    fireEvent.click(screen.getByTestId("side-split-pick-file"));

    const content = document.querySelector(".sw__content") as HTMLElement;
    expect(content.className).toContain("sw__content--split");
    expect(screen.getByTestId("side-pane-primary").textContent).toContain("tasks");
    const filesHost = document.querySelector(".sw__files-host") as HTMLElement;
    expect(filesHost.hidden).toBe(false);
    expect(filesHost.className).toContain("sw__pane--secondary");
    expect(filesHost.textContent).toContain("a.ts");
    expect(screen.getByTestId("side-tab-file").getAttribute("data-split")).toBe("true");

    const resizer = screen.getByTestId("side-split-resizer");
    expect(resizer.getAttribute("aria-valuenow")).toBe("50");
    fireEvent.keyDown(resizer, { key: "ArrowLeft" });
    expect(resizer.getAttribute("aria-valuenow")).toBe("46");
    fireEvent.doubleClick(resizer);
    expect(resizer.getAttribute("aria-valuenow")).toBe("50");

    // Clicking the right-pane tab swaps the two panes.
    fireEvent.click(screen.getByTestId("side-tab-file"));
    const filesHostAfter = document.querySelector(".sw__files-host") as HTMLElement;
    expect(filesHostAfter.className).toContain("sw__pane--primary");
    expect(filesHostAfter.hidden).toBe(false);
    expect(screen.getByTestId("side-pane-primary").hidden).toBe(true);
    expect(screen.getByTestId("side-pane-secondary").textContent).toContain("tasks");
    expect(screen.getByTestId("side-tab-tasks").getAttribute("data-split")).toBe("true");

    // Browser takes the full pane and drops the split.
    fireEvent.click(screen.getByTestId("side-tab-browser"));
    expect(content.className).not.toContain("sw__content--split");
    expect(screen.queryByTestId("side-split-resizer")).toBeNull();
    expect(screen.queryByTestId("side-pane-secondary")).toBeNull();
    expect(screen.queryByTestId("side-split-button")).toBeNull();
    const browserHost = document.querySelector(
      '.sw__persist-host[data-side-kind="browser"]',
    ) as HTMLElement;
    expect(browserHost.hidden).toBe(false);
  });

  it("closes a split from the split menu", () => {
    render(<Harness initial={fourTabState()} />);
    fireEvent.click(screen.getByTestId("side-split-button"));
    fireEvent.click(screen.getByTestId("side-split-pick-file"));
    fireEvent.click(screen.getByTestId("side-split-button"));
    fireEvent.click(screen.getByTestId("side-split-close"));
    expect(
      (document.querySelector(".sw__content") as HTMLElement).className,
    ).not.toContain("sw__content--split");
  });

  it("does not offer a split for a browser-only strip", () => {
    let state = emptySideWorkbenchState();
    state = openSideTab(state, "browser", {
      id: "b1",
      url: "https://example.com",
    });
    render(<Harness initial={state} />);
    expect(screen.queryByTestId("side-split-button")).toBeNull();
    expect(screen.queryByTestId("side-split-resizer")).toBeNull();
  });
});
