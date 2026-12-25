/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@/test/jsdomStubs";
import type { WorktreeCollectEvent } from "@/lib/gitWorktree";
import { worktreeCollectStore } from "@/lib/worktreeCollectStatus";
import { WorktreeCollectIndicator } from "./WorktreeCollectIndicator";

function ev(partial: Partial<WorktreeCollectEvent>): WorktreeCollectEvent {
  return {
    phase: "finished",
    sessionIds: ["s1"],
    path: null,
    removed: false,
    reason: null,
    detail: null,
    ...partial,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

beforeEach(() => {
  worktreeCollectStore.reset();
});

describe("WorktreeCollectIndicator", () => {
  it("renders nothing while idle", () => {
    const { container } = render(
      <WorktreeCollectIndicator locale="en" variant="pill" />,
    );
    expect(container.textContent).toBe("");
    expect(document.body.querySelector(".wt-collect-pill")).toBeNull();
  });

  it("shows an animated ring Spinner and aria-busy status pill while collecting", () => {
    render(<WorktreeCollectIndicator locale="en" variant="pill" />);
    act(() => {
      worktreeCollectStore.handleEvent(
        ev({
          phase: "started",
          collectId: "b1",
          total: 1,
          path: "/repo/my-worktree",
        }),
      );
    });
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toContain("Collecting worktree…");
    expect(status.textContent).toContain("my-worktree");
    // Spinner variant="ring" -> .session-activity-spinner
    expect(status.querySelector(".session-activity-spinner")).not.toBeNull();
    // Portaled directly under document.body (not inside React root).
    expect(status.closest(".wt-collect-pill-anchor")?.parentElement).toBe(
      document.body,
    );
  });

  it("shows aggregate progress for multi-worktree batches and brief completion on finish", () => {
    vi.useFakeTimers();
    render(<WorktreeCollectIndicator locale="zh" variant="pill" />);
    act(() => {
      worktreeCollectStore.handleEvent(
        ev({ phase: "started", collectId: "b1", total: 2, path: "/repo/a" }),
      );
      worktreeCollectStore.handleEvent(
        ev({ phase: "started", collectId: "b1", total: 2, path: "/repo/b" }),
      );
    });
    expect(screen.getByRole("status").textContent).toContain("1/2");
    expect(screen.getByRole("status").textContent).toContain("正在回收");

    act(() => {
      worktreeCollectStore.handleEvent(
        ev({ phase: "finished", collectId: "b1", path: "/repo/a", removed: true }),
      );
    });
    expect(screen.getByRole("status").textContent).toContain("2/2");
    expect(screen.getByRole("status").textContent).toContain("…b");

    act(() => {
      worktreeCollectStore.handleEvent(
        ev({ phase: "finished", collectId: "b1", path: "/repo/b", removed: true }),
      );
    });
    // Both finished -> success pill with Spinner replaced by check icon.
    const done = screen.getByRole("status");
    expect(done.textContent).toContain("已回收 2 个 worktree");
    expect(done.getAttribute("aria-busy")).toBeNull();
    expect(done.querySelector(".session-activity-spinner")).toBeNull();

    // Auto-dismisses after ~2.5s.
    act(() => {
      vi.advanceTimersByTime(2600);
    });
    expect(document.body.querySelector(".wt-collect-pill")).toBeNull();
  });

  it("shows a dismissible alert with redacted detail when removal fails", () => {
    render(<WorktreeCollectIndicator locale="en" variant="pill" />);
    act(() => {
      worktreeCollectStore.handleEvent(
        ev({
          phase: "started",
          collectId: "b1",
          path: "/Users/me/private/dirty-wt",
        }),
      );
    });
    act(() => {
      worktreeCollectStore.handleEvent(
        ev({
          phase: "finished",
          collectId: "b1",
          path: "/Users/me/private/dirty-wt",
          removed: false,
          reason: "remove-failed",
          detail:
            "fatal: '/Users/me/private/dirty-wt' contains modified or untracked files",
        }),
      );
    });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("dirty-wt");
    expect(alert.textContent).not.toContain("/Users/me/private/");
    expect(alert.querySelector(".session-activity-spinner")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.querySelector(".wt-collect-pill")).toBeNull();
  });

  it("shows aggregate removed count for multi-worktree batches on success", () => {
    render(<WorktreeCollectIndicator locale="en" variant="pill" />);
    act(() => {
      worktreeCollectStore.handleEvent(
        ev({ phase: "started", collectId: "b-m", total: 2, path: "/repo/a" }),
      );
      worktreeCollectStore.handleEvent(
        ev({ phase: "started", collectId: "b-m", total: 2, path: "/repo/b" }),
      );
    });
    act(() => {
      worktreeCollectStore.handleEvent(
        ev({ phase: "finished", collectId: "b-m", path: "/repo/a", removed: true }),
      );
      worktreeCollectStore.handleEvent(
        ev({ phase: "finished", collectId: "b-m", path: "/repo/b", removed: true }),
      );
    });
    expect(screen.getByRole("status").textContent).toContain("2 worktrees collected");
  });

  it("chip variant does not run pill auto-dismiss timers or dismiss global outcomes", () => {
    vi.useFakeTimers();
    act(() => {
      worktreeCollectStore.handleEvent(
        ev({ phase: "started", collectId: "other", path: "/repo/other" }),
      );
      worktreeCollectStore.handleEvent(
        ev({ phase: "finished", collectId: "other", path: "/repo/other", removed: true }),
      );
    });
    render(<WorktreeCollectIndicator variant="chip" path="/repo/wt-busy" locale="en" />);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    // Global outcome untouched by chip-only mount.
    expect(worktreeCollectStore.getSnapshot().outcome?.kind).toBe("removed");
  });

  it("renders chip spinner only for the matching busy path", () => {
    render(
      <>
        <WorktreeCollectIndicator variant="chip" path="/repo/wt-busy" locale="en" />
        <WorktreeCollectIndicator variant="chip" path="/repo/wt-idle" locale="en" />
      </>,
    );
    act(() => {
      worktreeCollectStore.handleEvent(
        ev({ phase: "started", collectId: "b1", path: "/repo/wt-busy" }),
      );
    });
    const chips = document.querySelectorAll(".wt-collect-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0]!.getAttribute("aria-busy")).toBe("true");
    expect(chips[0]!.querySelector(".session-activity-spinner")).not.toBeNull();
  });
});
