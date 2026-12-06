/** 代码智能导航使用的修饰键与位置校验工具。 */

export type PlatformKind = "mac" | "other";

export type ModifierClickEvent = {
  metaKey: boolean;
  ctrlKey: boolean;
};

/** Cmd+Click on macOS; Ctrl+Click elsewhere. */
export function isModifierClick(
  event: ModifierClickEvent,
  platform: PlatformKind,
): boolean {
  return platform === "mac" ? event.metaKey : event.ctrlKey;
}

/**
 * Validate a 1-based position coming from CodeMirror.
 *
 * Returns null for non-integers or values below 1 so callers never send a
 * position the host would have to guess about.
 */
export function toOneBasedLocation(
  line: number,
  column: number,
): { line: number; column: number } | null {
  if (!Number.isInteger(line) || !Number.isInteger(column)) return null;
  if (line < 1 || column < 1) return null;
  return { line, column };
}
