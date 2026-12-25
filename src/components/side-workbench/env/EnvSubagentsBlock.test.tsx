/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";
import { EnvSubagentsBlock } from "./EnvSubagentsBlock";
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

describe("EnvSubagentsBlock", () => {
  it("stays out of the environment panel while the session has no subagents", () => {
    const { container } = render(
      <EnvSubagentsBlock locale="en" sessionId={SESSION} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("follows the session: hidden on a session without runs, back with its own runs on return", () => {
    spawn("child-1", { description: "session one work" });
    const { container, rerender } = render(
      <EnvSubagentsBlock locale="en" sessionId={SESSION} />,
    );
    expect(screen.getByText("session one work")).toBeTruthy();

    rerender(<EnvSubagentsBlock locale="en" sessionId="parent-2" />);
    expect(container.firstChild).toBeNull();

    rerender(<EnvSubagentsBlock locale="en" sessionId={SESSION} />);
    expect(screen.getByTestId("env-block-subagents")).toBeTruthy();
    expect(screen.getByText("session one work")).toBeTruthy();
  });

  it("counts only the running subagents and drops the count once they finish", () => {
    spawn("a");
    spawn("b");
    spawn("c");
    subagentStore.apply({
      sessionId: SESSION,
      phase: "finished",
      subagentId: "b",
      status: "completed",
    });

    render(<EnvSubagentsBlock locale="en" sessionId={SESSION} />);

    const running = screen.getByTestId("env-subagents-running");
    expect(running.textContent).toBe("2");
    expect(running.getAttribute("aria-label")).toBe("2 running");

    act(() => {
      subagentStore.apply({
        sessionId: SESSION,
        phase: "finished",
        subagentId: "a",
        status: "failed",
      });
      subagentStore.apply({
        sessionId: SESSION,
        phase: "finished",
        subagentId: "c",
        status: "completed",
      });
    });

    expect(screen.queryByTestId("env-subagents-running")).toBeNull();
    expect(screen.getByTestId("env-block-subagents")).toBeTruthy();
  });

  it("shows status as a dot only and styles every lifecycle state", () => {
    spawn("running");
    spawn("completed");
    spawn("failed");
    spawn("cancelled");
    spawn("finished");
    subagentStore.apply({
      sessionId: SESSION,
      phase: "finished",
      subagentId: "completed",
      status: "completed",
    });
    subagentStore.apply({
      sessionId: SESSION,
      phase: "finished",
      subagentId: "failed",
      status: "failed",
    });
    subagentStore.apply({
      sessionId: SESSION,
      phase: "finished",
      subagentId: "cancelled",
      status: "cancelled",
    });
    subagentStore.apply({
      sessionId: SESSION,
      phase: "finished",
      subagentId: "finished",
    });

    render(<EnvSubagentsBlock locale="en" sessionId={SESSION} />);

    const expected: Array<[string, string]> = [
      ["running", "Running"],
      ["completed", "Completed"],
      ["failed", "Failed"],
      ["cancelled", "Cancelled"],
      ["finished", "Finished"],
    ];
    expected.forEach(([status, label]) => {
      const row = screen.getByTestId(`env-subagent-row-${status}`);
      expect(row.querySelector(".sw-env-agent__status")).toBeNull();
      expect(screen.queryByText(label)).toBeNull();
      const dot = row.querySelector(".sw-env-agent__dot");
      expect(dot?.classList.contains(`sw-env-agent__dot--${status}`)).toBe(true);
      expect(dot?.getAttribute("aria-label")).toBe(label);
      expect(dot?.getAttribute("title")).toBe(label);
    });
  });

  it("opens the side viewer on the clicked subagent and lets the panel navigate", () => {
    const requests: Array<{ sessionId: string; childId: string }> = [];
    const unsubscribe = subscribeSubagentViewerRequests(SESSION, (request) =>
      requests.push(request),
    );
    const onNavigate = vi.fn();
    spawn("child-1", {
      childSessionId: "agent-child-1",
      description: "delegated work",
      subagentType: "explore",
      model: "provider__agnes-2.5-flash",
      agentAddress: "worker@local",
    });
    render(
      <EnvSubagentsBlock
        locale="en"
        sessionId={SESSION}
        onNavigate={onNavigate}
      />,
    );

    // Identity shows type and model only: no provider prefix, address, or child session id.
    expect(screen.getByText("explore · agnes-2.5-flash")).toBeTruthy();
    expect(screen.queryByText(/agent-child-1/)).toBeNull();
    expect(screen.queryByText(/worker@local/)).toBeNull();

    fireEvent.click(screen.getByTestId("env-subagent-row-child-1"));

    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([{ sessionId: SESSION, childId: "child-1" }]);
    unsubscribe();
  });

  it("omits identity and counter lines the CLI never reported, and keeps output in the viewer", () => {
    spawn("child-1", { output: "final answer" });
    render(<EnvSubagentsBlock locale="en" sessionId={SESSION} />);

    const row = screen.getByTestId("env-subagent-row-child-1");
    expect(row.querySelector(".sw-env-agent__identity")).toBeNull();
    expect(row.querySelector(".sw-env-agent__meta")).toBeNull();
    expect(screen.queryByText("final answer")).toBeNull();
  });
});
