/**
 * Ops unified entry — pure destination catalog, routing keys, and honesty meta.
 *
 * Surfaces already on main:
 * - Project Tasks (Side Workbench tab)
 * - Session task board
 * - Batch agents (dispatch)
 *
 * No invented metrics — counts are host/App-provided only.
 */

/** Stable destination ids for the Ops hub. */
export type OpsEntryDestinationId =
  | "tasks"
  | "task_board"
  | "batch_agents";

/** Ordered catalog (hub rows + routing). */
export const OPS_ENTRY_DESTINATIONS: readonly OpsEntryDestinationId[] = [
  "tasks",
  "task_board",
  "batch_agents",
] as const;

/** Command-palette action ids that land on the same surfaces. */
export type OpsPaletteActionId =
  | "open-ops"
  | "open-tasks"
  | "open-task-board"
  | "open-batch-agents";

/** Hub open action — not a destination, opens the picker itself. */
export const OPS_ENTRY_HUB_ACTION_ID: OpsPaletteActionId = "open-ops";

/** Map a hub destination to its direct palette action id. */
export function opsEntryPaletteActionId(
  id: OpsEntryDestinationId,
): Exclude<OpsPaletteActionId, "open-ops"> {
  switch (id) {
    case "tasks":
      return "open-tasks";
    case "task_board":
      return "open-task-board";
    case "batch_agents":
      return "open-batch-agents";
  }
}

/** Inverse: palette destination → hub id (null for open-ops / unknown). */
export function opsEntryIdFromPaletteAction(
  actionId: string,
): OpsEntryDestinationId | null {
  switch (actionId) {
    case "open-tasks":
      return "tasks";
    case "open-task-board":
      return "task_board";
    case "open-batch-agents":
      return "batch_agents";
    default:
      return null;
  }
}

/** True when a palette id is the Ops hub or a destination. */
export function isOpsPaletteActionId(actionId: string): boolean {
  return (
    actionId === OPS_ENTRY_HUB_ACTION_ID ||
    opsEntryIdFromPaletteAction(actionId) != null
  );
}

/** Primary label i18n key for a destination. */
export function opsEntryLabelKey(
  id: OpsEntryDestinationId,
):
  | "ops.dest.projectTasks"
  | "ops.dest.taskBoard"
  | "ops.dest.batchAgents" {
  switch (id) {
    case "tasks":
      return "ops.dest.projectTasks";
    case "task_board":
      return "ops.dest.taskBoard";
    case "batch_agents":
      return "ops.dest.batchAgents";
  }
}

/** Short description i18n key under the label. */
export function opsEntryHintKey(
  id: OpsEntryDestinationId,
):
  | "ops.dest.projectTasksHint"
  | "ops.dest.taskBoardHint"
  | "ops.dest.batchAgentsHint" {
  switch (id) {
    case "tasks":
      return "ops.dest.projectTasksHint";
    case "task_board":
      return "ops.dest.taskBoardHint";
    case "batch_agents":
      return "ops.dest.batchAgentsHint";
  }
}

/** Where a destination opens: a Side Workbench tab or a workbench modal. */
export type OpsEntryRoute =
  | { kind: "side"; sideKind: "tasks" }
  | { kind: "modal"; modal: "task_board" | "batch_agents" };

/** Project Tasks never need an open chat; the tab shows its own no-project state. */
export function resolveOpsEntryRoute(id: OpsEntryDestinationId): OpsEntryRoute {
  switch (id) {
    case "tasks":
      return { kind: "side", sideKind: "tasks" };
    case "task_board":
      return { kind: "modal", modal: "task_board" };
    case "batch_agents":
      return { kind: "modal", modal: "batch_agents" };
  }
}

/** Live counts used only for honesty meta (never invent work). */
export type OpsEntryCounts = {
  /** Sessions that are busy / permission / connecting. */
  busySessionCount: number;
  /** Total sessions considered by the board (non-negative). */
  sessionCount: number;
  /** A project is open (its Tasks are listed in the Tasks tab). */
  hasActiveProject: boolean;
};

/** Per-row meta chip for empty / busy honesty. */
export type OpsEntryMetaKind =
  | "tasks_no_project"
  | "tasks_ready"
  | "board_empty"
  | "board_ready"
  | "batch_ready";

export type OpsEntryMeta = {
  kind: OpsEntryMetaKind;
  /** i18n key for the meta line. */
  labelKey:
    | "ops.meta.tasksNoProject"
    | "ops.meta.tasksProject"
    | "ops.meta.boardEmpty"
    | "ops.meta.boardReady"
    | "ops.meta.batchReady";
  vars?: Record<string, string | number>;
  /** Soft-empty: surface is openable but has nothing active. */
  empty: boolean;
};

function nonNeg(n: number | null | undefined): number {
  if (n == null || !Number.isFinite(n)) return 0;
  return Math.max(0, Math.floor(n));
}

/**
 * Honesty meta for one destination row.
 * Counts come from App/host only — never invent busy sessions.
 */
export function resolveOpsEntryMeta(
  id: OpsEntryDestinationId,
  counts: OpsEntryCounts,
): OpsEntryMeta {
  const sessions = nonNeg(counts.sessionCount);

  switch (id) {
    case "tasks":
      return counts.hasActiveProject
        ? { kind: "tasks_ready", labelKey: "ops.meta.tasksProject", empty: false }
        : { kind: "tasks_no_project", labelKey: "ops.meta.tasksNoProject", empty: true };
    case "task_board": {
      if (sessions <= 0) {
        return {
          kind: "board_empty",
          labelKey: "ops.meta.boardEmpty",
          empty: true,
        };
      }
      return {
        kind: "board_ready",
        labelKey: "ops.meta.boardReady",
        vars: { n: sessions },
        empty: false,
      };
    }
    case "batch_agents":
      return {
        kind: "batch_ready",
        labelKey: "ops.meta.batchReady",
        empty: false,
      };
  }
}

export type OpsEntryRow = {
  id: OpsEntryDestinationId;
  /** Palette action to dispatch when the row is chosen. */
  paletteActionId: Exclude<OpsPaletteActionId, "open-ops">;
  labelKey: ReturnType<typeof opsEntryLabelKey>;
  hintKey: ReturnType<typeof opsEntryHintKey>;
  meta: OpsEntryMeta;
};

/** Build ordered hub rows with honesty meta. */
export function buildOpsEntryRows(counts: OpsEntryCounts): OpsEntryRow[] {
  return OPS_ENTRY_DESTINATIONS.map((id) => ({
    id,
    paletteActionId: opsEntryPaletteActionId(id),
    labelKey: opsEntryLabelKey(id),
    hintKey: opsEntryHintKey(id),
    meta: resolveOpsEntryMeta(id, counts),
  }));
}

/** Hub-level empty banner when the fleet is fully idle / empty. */
export type OpsEntryEmptyBanner =
  | {
      kind: "no_sessions";
      titleKey: "ops.empty.noSessions";
      hintKey: "ops.empty.noSessionsHint";
    }
  | {
      kind: "no_busy";
      titleKey: "ops.empty.noBusy";
      hintKey: "ops.empty.noBusyHint";
    };

/**
 * Optional banner above destination rows.
 * Returns null when there is busy work (no fleet-level empty story).
 */
export function resolveOpsEntryEmptyBanner(
  counts: OpsEntryCounts,
): OpsEntryEmptyBanner | null {
  const sessions = nonNeg(counts.sessionCount);
  const busy = nonNeg(counts.busySessionCount);
  if (sessions <= 0) {
    return {
      kind: "no_sessions",
      titleKey: "ops.empty.noSessions",
      hintKey: "ops.empty.noSessionsHint",
    };
  }
  if (busy <= 0) {
    return {
      kind: "no_busy",
      titleKey: "ops.empty.noBusy",
      hintKey: "ops.empty.noBusyHint",
    };
  }
  return null;
}
