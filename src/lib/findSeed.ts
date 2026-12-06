/**
 * In-file find seeding (Cmd/Ctrl+F with text selected).
 *
 * The find bar input is a single-line `<input>`; a multi-line selection would
 * lose its newlines there and search for something the user never typed, so
 * such selections fall back to an empty query. The cap keeps a huge selection
 * from turning into a meaningless partial-word search.
 */

/** Longest selection that is still worth seeding as a literal query. */
export const FIND_SEED_MAX_LENGTH = 200;

export function findSeedFromSelection(text: string | null | undefined): string {
  const trimmed = text?.trim();
  if (!trimmed) return "";
  if (/[\r\n]/.test(trimmed)) return "";
  if (trimmed.length > FIND_SEED_MAX_LENGTH) return "";
  return trimmed;
}

/**
 * Seed from a DOM selection, but only when both ends sit inside `root`.
 * Keeps a selection made in the tree or sidebar from becoming the query.
 */
export function findSeedFromDomSelection(
  selection: Pick<
    Selection,
    "anchorNode" | "focusNode" | "isCollapsed" | "toString"
  > | null,
  root: Node,
): string {
  if (!selection || selection.isCollapsed) return "";
  const { anchorNode, focusNode } = selection;
  if (
    !anchorNode ||
    !focusNode ||
    !root.contains(anchorNode) ||
    !root.contains(focusNode)
  ) {
    return "";
  }
  return findSeedFromSelection(selection.toString());
}
