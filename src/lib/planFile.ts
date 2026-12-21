/**
 * Plan panel file view — the session's plan mode `plan.md`, read through the
 * host (`session_plan_file_read`, restricted to the path the host resolves).
 */

export type PlanFileStatus = "noSession" | "missing" | "unreadable" | "ok";

/** Host `PlanFileRead`. `body` is only sent when `changed`. */
export type PlanFileRead = {
  status: PlanFileStatus;
  path?: string | null;
  displayPath?: string | null;
  body?: string | null;
  fingerprint?: string | null;
  changed: boolean;
  error?: string | null;
};

export type PlanFileEmptyReason = "noPlan" | "missing" | "unreadable";

export type PlanFileView =
  | { source: "file"; markdown: string }
  | { source: "memory"; markdown: string; reason: PlanFileEmptyReason }
  | { source: "none"; reason: PlanFileEmptyReason };

/** Poll interval while the Plan panel is visible. */
export const PLAN_FILE_POLL_MS = 2000;

/**
 * Short header label: keeps the root (`~`, `/`, drive) and the last two
 * segments; the full path belongs in the hover tip.
 */
export function shortPlanPathLabel(
  path: string | null | undefined,
  max = 48,
): string {
  const p = (path ?? "").trim();
  if (!p || p.length <= max) return p;
  const sep = p.includes("\\") && !p.includes("/") ? "\\" : "/";
  const parts = p.split(/[/\\]/);
  const root = parts[0] === "" ? "" : parts[0]!;
  const tail = parts.filter(Boolean).slice(-2).join(sep);
  return `${root}${sep}…${sep}${tail}`;
}

/** Decide what the Plan panel renders from the file read + in-memory body. */
export function resolvePlanFileView(input: {
  file: PlanFileRead | null;
  /** Last body read from the file (kept across unchanged polls). */
  fileBody: string | null;
  /** Plan body received over the session (event / persisted chrome). */
  memoryBody: string | null | undefined;
  /** A file was shown earlier for this session. */
  sawFile: boolean;
}): PlanFileView {
  const { file } = input;
  const fileText = (input.fileBody ?? "").trim();
  if (file?.status === "ok" && fileText) {
    return { source: "file", markdown: fileText };
  }
  let reason: PlanFileEmptyReason = "noPlan";
  if (file?.status === "unreadable") reason = "unreadable";
  else if (input.sawFile || (file?.status === "ok" && !fileText)) reason = "missing";
  const memory = (input.memoryBody ?? "").trim();
  if (memory) {
    return {
      source: "memory",
      markdown: memory,
      reason: reason === "noPlan" ? "missing" : reason,
    };
  }
  if (file?.status === "ok") reason = input.sawFile ? "missing" : "noPlan";
  return { source: "none", reason };
}
