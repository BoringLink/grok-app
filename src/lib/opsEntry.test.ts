import { describe, expect, it } from "vitest";
import {
  OPS_ENTRY_DESTINATIONS,
  OPS_ENTRY_HUB_ACTION_ID,
  buildOpsEntryRows,
  isOpsPaletteActionId,
  opsEntryHintKey,
  opsEntryIdFromPaletteAction,
  opsEntryLabelKey,
  opsEntryPaletteActionId,
  resolveOpsEntryEmptyBanner,
  resolveOpsEntryMeta,
  resolveOpsEntryRoute,
  type OpsEntryCounts,
} from "./opsEntry";

const idle: OpsEntryCounts = {
  busySessionCount: 0,
  sessionCount: 3,
  hasActiveProject: true,
};

describe("opsEntry catalog", () => {
  it("lists destinations in stable order", () => {
    expect([...OPS_ENTRY_DESTINATIONS]).toEqual([
      "tasks",
      "task_board",
      "batch_agents",
    ]);
  });

  it("maps destinations to palette action ids and back", () => {
    for (const id of OPS_ENTRY_DESTINATIONS) {
      const action = opsEntryPaletteActionId(id);
      expect(opsEntryIdFromPaletteAction(action)).toBe(id);
      expect(isOpsPaletteActionId(action)).toBe(true);
    }
    expect(opsEntryIdFromPaletteAction(OPS_ENTRY_HUB_ACTION_ID)).toBeNull();
    expect(isOpsPaletteActionId(OPS_ENTRY_HUB_ACTION_ID)).toBe(true);
    expect(opsEntryIdFromPaletteAction("doctor")).toBeNull();
    expect(isOpsPaletteActionId("doctor")).toBe(false);
  });

  it("uses stable label/hint keys per destination", () => {
    expect(opsEntryLabelKey("tasks")).toBe("ops.dest.projectTasks");
    expect(opsEntryHintKey("tasks")).toBe("ops.dest.projectTasksHint");
    expect(opsEntryLabelKey("task_board")).toBe("ops.dest.taskBoard");
    expect(opsEntryHintKey("task_board")).toBe("ops.dest.taskBoardHint");
    expect(opsEntryLabelKey("batch_agents")).toBe("ops.dest.batchAgents");
    expect(opsEntryHintKey("batch_agents")).toBe("ops.dest.batchAgentsHint");
  });
});

describe("resolveOpsEntryRoute", () => {
  it("opens the Tasks side tab for the hub tasks row", () => {
    expect(resolveOpsEntryRoute("tasks")).toEqual({
      kind: "side",
      sideKind: "tasks",
    });
  });

  it("opens the Tasks side tab for the palette open-tasks action", () => {
    const dest = opsEntryIdFromPaletteAction("open-tasks");
    expect(dest).not.toBeNull();
    expect(resolveOpsEntryRoute(dest!)).toEqual({
      kind: "side",
      sideKind: "tasks",
    });
  });

  it("keeps the board and batch dispatch as modals", () => {
    expect(resolveOpsEntryRoute("task_board")).toEqual({
      kind: "modal",
      modal: "task_board",
    });
    expect(resolveOpsEntryRoute("batch_agents")).toEqual({
      kind: "modal",
      modal: "batch_agents",
    });
  });
});

describe("resolveOpsEntryMeta", () => {
  it("tasks: no project is empty honesty", () => {
    const meta = resolveOpsEntryMeta("tasks", {
      ...idle,
      hasActiveProject: false,
    });
    expect(meta).toEqual({
      kind: "tasks_no_project",
      labelKey: "ops.meta.tasksNoProject",
      empty: true,
    });
  });

  it("tasks: ready for the active project without a chat", () => {
    const meta = resolveOpsEntryMeta("tasks", {
      busySessionCount: 0,
      sessionCount: 0,
      hasActiveProject: true,
    });
    expect(meta).toEqual({
      kind: "tasks_ready",
      labelKey: "ops.meta.tasksProject",
      empty: false,
    });
  });

  it("board: empty vs ready", () => {
    expect(
      resolveOpsEntryMeta("task_board", { ...idle, sessionCount: 0 }).kind,
    ).toBe("board_empty");
    expect(
      resolveOpsEntryMeta("task_board", { ...idle, sessionCount: 5 }),
    ).toMatchObject({
      kind: "board_ready",
      vars: { n: 5 },
      empty: false,
    });
  });

  it("batch is always ready (no invented counts)", () => {
    const meta = resolveOpsEntryMeta("batch_agents", idle);
    expect(meta.kind).toBe("batch_ready");
    expect(meta.empty).toBe(false);
  });

  it("clamps negative / non-finite counts to zero", () => {
    const counts: OpsEntryCounts = {
      busySessionCount: -3,
      sessionCount: Number.NaN,
      hasActiveProject: true,
    };
    expect(resolveOpsEntryMeta("task_board", counts).kind).toBe("board_empty");
  });
});

describe("buildOpsEntryRows", () => {
  it("returns one row per destination with palette routing", () => {
    const rows = buildOpsEntryRows(idle);
    expect(rows.map((r) => r.id)).toEqual([...OPS_ENTRY_DESTINATIONS]);
    expect(rows.map((r) => r.paletteActionId)).toEqual([
      "open-tasks",
      "open-task-board",
      "open-batch-agents",
    ]);
    for (const row of rows) {
      expect(row.labelKey).toBe(opsEntryLabelKey(row.id));
      expect(row.hintKey).toBe(opsEntryHintKey(row.id));
      expect(row.meta).toEqual(resolveOpsEntryMeta(row.id, idle));
    }
  });
});

describe("resolveOpsEntryEmptyBanner", () => {
  it("no sessions", () => {
    expect(
      resolveOpsEntryEmptyBanner({
        busySessionCount: 0,
        sessionCount: 0,
        hasActiveProject: false,
      }),
    ).toEqual({
      kind: "no_sessions",
      titleKey: "ops.empty.noSessions",
      hintKey: "ops.empty.noSessionsHint",
    });
  });

  it("sessions but none busy", () => {
    expect(resolveOpsEntryEmptyBanner(idle)).toEqual({
      kind: "no_busy",
      titleKey: "ops.empty.noBusy",
      hintKey: "ops.empty.noBusyHint",
    });
  });

  it("null when fleet has busy work", () => {
    expect(
      resolveOpsEntryEmptyBanner({
        ...idle,
        busySessionCount: 2,
      }),
    ).toBeNull();
  });
});
