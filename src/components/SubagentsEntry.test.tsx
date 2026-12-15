// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "@/test/jsdomStubs";
import { SubagentsEntry } from "./SubagentsEntry";
import { subagentStore } from "@/lib/subagentStore";
import { subscribeSubagentViewerRequests } from "@/lib/subagentViewerRequest";

const SESSION = "parent-1";

function spawn(subagentId: string, extra: Record<string, unknown> = {}) {
  subagentStore.apply({ sessionId: SESSION, phase: "spawned", subagentId, ...extra });
}

afterEach(() => {
  cleanup();
  subagentStore.resetForTests();
});

describe("SubagentsEntry", () => {
  it("stays out of the header while the session has no subagents", () => {
    const { container } = render(<SubagentsEntry locale="en" sessionId={SESSION} />);
    expect(container.firstChild).toBeNull();
  });

  it("follows the session: hidden on a session without runs, back with its own runs on return", () => {
    spawn("child-1", { description: "session one work" });
    const { container, rerender } = render(<SubagentsEntry locale="en" sessionId={SESSION} />);

    fireEvent.click(screen.getByTestId("subagents-entry"));
    expect(screen.getByText("session one work")).toBeTruthy();

    rerender(<SubagentsEntry locale="en" sessionId="parent-2" />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("subagents-menu")).toBeNull();

    rerender(<SubagentsEntry locale="en" sessionId={SESSION} />);
    expect(screen.getByTestId("subagents-entry")).toBeTruthy();
    fireEvent.click(screen.getByTestId("subagents-entry"));
    expect(screen.getByText("session one work")).toBeTruthy();
  });

  it("badges only the running subagents and drops the badge once they finish", () => {
    spawn("a");
    spawn("b");
    spawn("c");
    subagentStore.apply({ sessionId: SESSION, phase: "finished", subagentId: "b", status: "completed" });

    render(<SubagentsEntry locale="en" sessionId={SESSION} />);

    expect(screen.getByTestId("subagents-badge").textContent).toBe("2");
    expect(screen.getByTestId("subagents-entry").getAttribute("aria-label")).toBe(
      "Subagents · 2 running",
    );

    act(() => {
      subagentStore.apply({ sessionId: SESSION, phase: "finished", subagentId: "a", status: "failed" });
      subagentStore.apply({ sessionId: SESSION, phase: "finished", subagentId: "c", status: "completed" });
    });

    expect(screen.queryByTestId("subagents-badge")).toBeNull();
    expect(screen.getByTestId("subagents-entry").getAttribute("aria-label")).toBe("Subagents");
  });

  it("opens the side viewer on the clicked subagent and closes the bubble", async () => {
    const requests: Array<{ sessionId: string; childId: string }> = [];
    const unsubscribe = subscribeSubagentViewerRequests(SESSION, (request) => requests.push(request));
    spawn("child-1", {
      childSessionId: "agent-child-1",
      description: "delegated work",
      subagentType: "explore",
      model: "provider__agnes-2.5-flash",
      agentAddress: "worker@local",
    });
    render(<SubagentsEntry locale="en" sessionId={SESSION} />);

    fireEvent.click(screen.getByTestId("subagents-entry"));
    expect(screen.getByTestId("subagents-menu")).toBeTruthy();
    // Identity is honest: only the model, never the provider prefix or address.
    expect(screen.getByText("explore · agnes-2.5-flash · agent-child-1")).toBeTruthy();
    expect(screen.queryByText(/worker@local/)).toBeNull();

    fireEvent.click(screen.getByTestId("subagents-row-child-1"));

    expect(requests).toEqual([{ sessionId: SESSION, childId: "child-1" }]);
    // The bubble stays mounted through its exit transition, then unmounts.
    await waitFor(() => expect(screen.queryByTestId("subagents-menu")).toBeNull());
    unsubscribe();
  });

  it("omits identity and counter lines the CLI never reported, and keeps output in the viewer", () => {
    spawn("child-1", { output: "final answer" });
    render(<SubagentsEntry locale="en" sessionId={SESSION} />);

    fireEvent.click(screen.getByTestId("subagents-entry"));

    const row = screen.getByTestId("subagents-row-child-1");
    expect(row.querySelector(".subagents-menu__identity")).toBeNull();
    expect(row.querySelector(".subagents-menu__meta")).toBeNull();
    expect(screen.queryByText("final answer")).toBeNull();
  });
});
