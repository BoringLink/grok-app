/**
 * Catalog rows that disappeared since the last snapshot.
 * First snapshot (`prev == null`) is not a deletion.
 */
export function vanishedSessionIds(
  prev: ReadonlySet<string> | null,
  nextIds: readonly string[],
): string[] {
  if (!prev) return [];
  const next = new Set(nextIds);
  const gone: string[] = [];
  for (const id of prev) {
    if (!next.has(id)) gone.push(id);
  }
  return gone;
}

/** Startup toast window: a purge that finished just before the UI mounted. */
export const ARCHIVED_PURGE_NOTICE_MS = 120_000;

export function shouldToastArchivedPurge(opts: {
  count: number;
  atMs: number;
  nowMs: number;
  lastToastedAtMs: number;
  fromEvent: boolean;
}): boolean {
  if (!Number.isFinite(opts.count) || opts.count <= 0) return false;
  if (opts.atMs > 0 && opts.atMs === opts.lastToastedAtMs) return false;
  if (!opts.fromEvent) {
    if (!(opts.atMs > 0) || opts.nowMs - opts.atMs > ARCHIVED_PURGE_NOTICE_MS) {
      return false;
    }
  }
  return true;
}
