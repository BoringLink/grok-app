/**
 * Display status for a `tool_step` row, normalized from the raw ACP status.
 */

export type ToolStepStatus = "running" | "completed" | "failed" | "cancelled";

const RUNNING_STATUSES = new Set(["in_progress", "pending", "running", ""]);

const FAILED_STATUSES = new Set(["failed", "error", "rejected"]);

const CANCELLED_STATUSES = new Set(["cancelled", "canceled"]);

export function normalizeToolStepStatus(
  status: string | null | undefined,
  streaming?: boolean,
): ToolStepStatus {
  if (streaming) return "running";
  const s = (status || "").toLowerCase().trim();
  if (RUNNING_STATUSES.has(s)) return "running";
  if (FAILED_STATUSES.has(s)) return "failed";
  if (CANCELLED_STATUSES.has(s)) return "cancelled";
  // completed / done / success and unknown terminal-ish labels.
  return "completed";
}
