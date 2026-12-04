/**
 * Modifier-click and keyboard decisions for code-intelligence jumps.
 *
 * Kept platform-agnostic so the CodeMirror extension and the read-only preview
 * share one definition of "jump", and tests can pin macOS vs other platforms.
 */

export type PlatformKind = "mac" | "other";

export type ModifierClickEvent = {
  metaKey: boolean;
  ctrlKey: boolean;
};

export type CodeIntelKeyEvent = {
  key: string;
  shiftKey?: boolean;
};

export type CodeIntelCommand = "definition" | "references";

/** Cmd+Click on macOS; Ctrl+Click elsewhere. */
export function isModifierClick(
  event: ModifierClickEvent,
  platform: PlatformKind,
): boolean {
  return platform === "mac" ? event.metaKey : event.ctrlKey;
}

/** F12 jumps to the definition; Shift+F12 finds references. */
export function codeIntelCommandFor(
  event: CodeIntelKeyEvent,
): CodeIntelCommand | null {
  if (event.key !== "F12") return null;
  return event.shiftKey ? "references" : "definition";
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
