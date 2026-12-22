/**
 * @vitest-environment jsdom
 *
 * Plan side tab driven through its visible controls; only the host transport is stubbed.
 */
import "@/test/jsdomStubs";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanFileRead } from "@/lib/planFile";
import type { PlanReviewState } from "@/lib/planBody";

const sessionPlanFileRead = vi.hoisted(() => vi.fn());
const pathReveal = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  sessionPlanFileRead,
  pathReveal,
}));

import { PlanTab } from "./PlanTab";

const PATH = "/Users/me/.grok/sessions/%2FUsers%2Fme%2Frepo/0193f-abc/plan.md";
const DISPLAY = "~/.grok/sessions/%2FUsers%2Fme%2Frepo/0193f-abc/plan.md";

function okRead(body: string | null, fingerprint = "1:10"): PlanFileRead {
  return {
    status: "ok",
    path: PATH,
    displayPath: DISPLAY,
    body,
    fingerprint,
    changed: body != null,
    error: null,
  };
}

function livePlan(over: Partial<PlanReviewState> = {}): PlanReviewState {
  return {
    visible: true,
    waiting: false,
    title: "Plan",
    body: "# From the chat event",
    entries: [],
    rpcId: 7,
    toolCallId: "tc-1",
    ...over,
  };
}

const writeText = vi.fn(async () => undefined);

beforeEach(() => {
  Object.assign(navigator, { clipboard: { writeText } });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  sessionPlanFileRead.mockReset();
  pathReveal.mockClear();
  writeText.mockClear();
});

describe("PlanTab plan file", () => {
  it("renders the plan file and shows the shortened path with the full path on hover", async () => {
    sessionPlanFileRead.mockResolvedValue(okRead("# Ship the feature\n\n1. Write tests"));
    render(<PlanTab locale="en" sessionId="s1" plan={null} />);

    expect(await screen.findByText("Ship the feature")).toBeTruthy();
    expect(sessionPlanFileRead).toHaveBeenCalledWith("s1", null);
    const path = screen.getByTestId("plan-file-path");
    expect(path.textContent).toBe("~/…/0193f-abc/plan.md");
    expect(path.getAttribute("aria-label")).toBe(`Plan file: ${PATH}`);
  });

  it("re-renders when the plan file changes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    sessionPlanFileRead
      .mockResolvedValueOnce(okRead("# First draft", "1:13"))
      .mockResolvedValueOnce({ ...okRead(null, "1:13"), changed: false })
      .mockResolvedValue(okRead("# Second draft", "2:14"));
    render(<PlanTab locale="en" sessionId="s1" plan={null} />);
    expect(await screen.findByText("First draft")).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(screen.getByText("First draft")).toBeTruthy();
    expect(sessionPlanFileRead).toHaveBeenLastCalledWith("s1", "1:13");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(screen.getByText("Second draft")).toBeTruthy();
  });

  it("stops polling the old session when the session changes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    sessionPlanFileRead.mockResolvedValue(okRead("# Plan"));
    const view = render(<PlanTab locale="en" sessionId="s1" plan={null} />);
    await screen.findByText("Plan");
    view.rerender(<PlanTab locale="en" sessionId="s2" plan={null} />);
    sessionPlanFileRead.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    const sessions = new Set(sessionPlanFileRead.mock.calls.map((c) => c[0]));
    expect([...sessions]).toEqual(["s2"]);
  });

  it("copies the path and reveals the file", async () => {
    sessionPlanFileRead.mockResolvedValue(okRead("# Plan"));
    render(<PlanTab locale="en" sessionId="s1" plan={null} />);
    await screen.findByTestId("plan-file-header");

    fireEvent.click(screen.getByTestId("plan-file-copy"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PATH));

    fireEvent.click(screen.getByTestId("plan-file-reveal"));
    expect(pathReveal).toHaveBeenCalledWith(PATH);
  });

  it("shows the no-plan empty state without a file header when there is no plan", async () => {
    sessionPlanFileRead.mockResolvedValue({
      status: "missing",
      path: PATH,
      displayPath: DISPLAY,
      changed: false,
    });
    render(<PlanTab locale="en" sessionId="s1" plan={null} />);
    await waitFor(() => expect(sessionPlanFileRead).toHaveBeenCalled());
    expect(screen.getByTestId("plan-resource-empty").getAttribute("data-empty-kind")).toBe(
      "idle",
    );
    expect(screen.queryByTestId("plan-file-header")).toBeNull();
  });

  it("explains an unreadable plan file", async () => {
    sessionPlanFileRead.mockResolvedValue({
      status: "unreadable",
      path: PATH,
      displayPath: DISPLAY,
      changed: false,
      error: "file too large",
    });
    render(<PlanTab locale="en" sessionId="s1" plan={null} />);
    expect(await screen.findByText("Can't read the plan file")).toBeTruthy();
    expect(screen.getByText("file too large")).toBeTruthy();
  });

  it("falls back to the in-memory plan body with a label when the file is missing", async () => {
    sessionPlanFileRead.mockResolvedValue({
      status: "missing",
      path: PATH,
      displayPath: DISPLAY,
      changed: false,
    });
    render(
      <PlanTab
        locale="en"
        sessionId="s1"
        plan={livePlan({ visible: false, rpcId: null, body: "# Remembered plan" })}
      />,
    );
    expect(await screen.findByTestId("plan-file-memory-note")).toBeTruthy();
    expect(screen.getByText("Remembered plan")).toBeTruthy();
    expect(screen.getByTestId("plan-file-body").getAttribute("data-source")).toBe("memory");
  });

  it("keeps Approve and Request changes working during a live review", async () => {
    sessionPlanFileRead.mockResolvedValue(okRead("# Plan from the file"));
    const onApprove = vi.fn();
    const onChanges = vi.fn();
    render(
      <PlanTab
        locale="en"
        sessionId="s1"
        plan={livePlan()}
        onApprovePlan={onApprove}
        onRequestPlanChanges={onChanges}
      />,
    );
    await screen.findByTestId("plan-file-header");
    // The file body replaces the memory body after the header paints; Approve
    // is disabled until the draft catches up, so wait for it rather than click early.
    await waitFor(() =>
      expect((screen.getByTestId("plan-review-approve") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId("plan-review-approve"));
    expect(onApprove).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("plan-review-request-changes"));
    expect(onChanges).toHaveBeenCalledTimes(1);
  });
});

describe("PlanTab steps-only plan", () => {
  it("shows the empty state, not a review header, for ACP steps alone", () => {
    render(
      <PlanTab
        locale="en"
        sessionId={null}
        plan={livePlan({
          body: "",
          rpcId: null,
          waiting: true,
          entries: [
            { content: "Read the code", status: "completed" },
            { content: "Write the fix", status: "pending" },
          ],
        })}
      />,
    );
    expect(screen.queryByTestId("plan-review-panel")).toBeNull();
    expect(screen.getByTestId("plan-resource-empty")).toBeTruthy();
    expect(screen.queryByText("Write the fix")).toBeNull();
  });
});
