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

/**
 * macOS keeps `/var`, `/tmp` and `/etc` as symlinks of `/private/*`. The host
 * canonicalizes absolute paths before returning them, while a project root can
 * keep the symlinked spelling, so a plain prefix check misses every file.
 * Compare both spellings before treating the path as outside the project.
 */
function rootSpellings(root: string): string[] {
  if (!root.startsWith("/") || root === "/private") return [root];
  if (root.startsWith("/private/")) return [root, root.slice("/private".length)];
  return [root, `/private${root}`];
}

export function toProjectRelative(
  projectPath: string | null | undefined,
  absolutePath: string,
): string | null {
  const root = normalizePath(projectPath ?? "");
  const abs = normalizePath(absolutePath);
  if (!abs) return null;
  if (!root) return isAbsolutePath(abs) ? null : abs;
  if (!isAbsolutePath(abs)) return abs;
  for (const candidate of rootSpellings(root)) {
    if (abs === candidate) return "";
    if (abs.startsWith(`${candidate}/`)) return abs.slice(candidate.length + 1);
  }
  return null;
}

export function toAbsolutePath(
  projectPath: string | null | undefined,
  path: string,
): string {
  if (isAbsolutePath(path)) return path;
  const root = normalizePath(projectPath ?? "");
  return root ? `${root}/${path.replace(/^\/+/, "")}` : path;
}
