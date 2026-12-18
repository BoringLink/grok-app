import { describe, expect, it } from "vitest";
import { resolveAgentsRailEmptyState } from "./agentsRail";

describe("resolveAgentsRailEmptyState", () => {
  it("returns null when tasks are visible", () => {
    expect(
      resolveAgentsRailEmptyState({
        hasTasks: true,
        filterActive: false,
        sessionBusy: false,
      }),
    ).toBeNull();
    expect(
      resolveAgentsRailEmptyState({
        hasTasks: true,
        filterActive: true,
        sessionBusy: true,
      }),
    ).toBeNull();
  });

  it("returns filter_empty when filters hid all rows", () => {
    expect(
      resolveAgentsRailEmptyState({
        hasTasks: false,
        filterActive: true,
        sessionBusy: false,
      }),
    ).toEqual({
      kind: "filter_empty",
      titleKey: "agentsRail.filterEmpty",
      hintKey: "agentsRail.filterEmptyHint",
      showClearFilters: true,
    });
  });

  it("returns no_tasks when session is busy but no tool rows", () => {
    expect(
      resolveAgentsRailEmptyState({
        hasTasks: false,
        filterActive: false,
        sessionBusy: true,
      }),
    ).toEqual({
      kind: "no_tasks",
      titleKey: "agentsRail.noTasks",
      hintKey: "agentsRail.busyHint",
      showClearFilters: false,
    });
  });

  it("returns idle_hint when session is idle with no tasks", () => {
    expect(
      resolveAgentsRailEmptyState({
        hasTasks: false,
        filterActive: false,
        sessionBusy: false,
      }),
    ).toEqual({
      kind: "idle_hint",
      titleKey: "agentsRail.noTasks",
      hintKey: "agentsRail.idleHint",
      showClearFilters: false,
    });
  });

  it("prefers filter_empty over busy/idle when filters active", () => {
    expect(
      resolveAgentsRailEmptyState({
        hasTasks: false,
        filterActive: true,
        sessionBusy: true,
      })?.kind,
    ).toBe("filter_empty");
  });
});
