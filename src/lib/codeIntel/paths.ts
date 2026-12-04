/**
 * Path conversion between the Files pane (absolute OS paths) and the host code
 * index (project-relative POSIX paths).
 *
 * Returns null when an absolute path escapes the project root so callers skip
 * the jump instead of asking the host about a file outside the index.
 */

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:\//.test(value);
}

export function toProjectRelative(
  projectPath: string | null | undefined,
  absolutePath: string,
): string | null {
  const root = normalizePath(projectPath ?? "");
  const abs = normalizePath(absolutePath);
  if (!abs) return null;
  if (!root) return isAbsolutePath(abs) ? null : abs;
  if (abs === root) return "";
  if (abs.startsWith(`${root}/`)) return abs.slice(root.length + 1);
  return isAbsolutePath(abs) ? null : abs;
}

export function toAbsolutePath(
  projectPath: string | null | undefined,
  path: string,
): string {
  if (isAbsolutePath(path)) return path;
  const root = normalizePath(projectPath ?? "");
  return root ? `${root}/${path.replace(/^\/+/, "")}` : path;
}
