/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";
import { PlanStatusBar, type PlanStatusBarLabels } from "./PlanStatusBar";

afterEach(cleanup);

const labels: PlanStatusBarLabels = {
  goal: "Goal active",
  planMode: "Plan mode",
  progress: "Plan in progress",
  review: "Plan ready for review",
  done: "Plan complete",
  resume: "Plan restored",
  approve: "Approve",
  changes: "Request changes",
  dismiss: "Dismiss",
  exitPlanMode: "Exit plan mode",
  expand: "Open in Resources",
  clearGoal: "Clear goal",
  aria: "Plan and goal status",
};

const steps = [
  { content: "Read code", status: "completed" },
  { content: "Write tests", status: "in_progress" },
];

describe("PlanStatusBar", () => {
  it("does not render for a steps-only plan", () => {
    render(
      <PlanStatusBar
        goalMode={false}
        mode="agent"
        planVisible
        planWaiting
        hasBody={false}
        entries={steps}
        labels={labels}
      />,
    );
    expect(screen.queryByTestId("plan-status-bar")).toBeNull();
  });

  it("shows no step fraction, current step or meter alongside a plan body", () => {
    render(
      <PlanStatusBar
        goalMode={false}
        mode="agent"
        planVisible
        planWaiting
        hasBody
        entries={steps}
        labels={labels}
      />,
    );
    const bar = screen.getByTestId("plan-status-bar");
    expect(bar.textContent).toContain("Plan in progress");
    expect(bar.textContent).not.toContain("1/2");
    expect(bar.textContent).not.toContain("Write tests");
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("keeps the plan review actions", () => {
    const onApprove = vi.fn();
    const onRequestChanges = vi.fn();
    render(
      <PlanStatusBar
        goalMode={false}
        mode="plan"
        planVisible
        planWaiting={false}
        planRpcId={7}
        hasBody
        entries={steps}
        labels={labels}
        onApprove={onApprove}
        onRequestChanges={onRequestChanges}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onRequestChanges).toHaveBeenCalledTimes(1);
  });

  it("keeps the goal strip with clear goal", () => {
    const onClearGoal = vi.fn();
    render(
      <PlanStatusBar
        goalMode
        mode="agent"
        planVisible={false}
        planWaiting
        entries={[]}
        labels={labels}
        onClearGoal={onClearGoal}
      />,
    );
    expect(screen.getByTestId("plan-status-bar").dataset.kind).toBe("goal");
    fireEvent.click(screen.getByTestId("plan-status-clear-goal"));
    expect(onClearGoal).toHaveBeenCalledTimes(1);
  });
});
