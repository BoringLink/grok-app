/**
 * Settings → Archived grouping. Newest archive clock first.
 */
import type { Project, SessionRow } from "@/lib/app/sidebarModels";

export type ArchivedProjectGroup = {
  id: string | null;
  name: string;
  sessions: SessionRow[];
};

/** Archive clock for display and sort: `archivedAt`, else `updatedAt`. */
export function archivedSessionWhen(session: {
  archivedAt?: string | null;
  updatedAt: string;
}): string {
  const archivedAt = (session.archivedAt || "").trim();
  return archivedAt || session.updatedAt;
}

export function groupArchivedSessions(
  sessions: readonly SessionRow[],
  projects: readonly Project[],
  orphanName: string,
): ArchivedProjectGroup[] {
  const archived = sessions
    .filter((s) => s.archived)
    .slice()
    .sort(
      (a, b) =>
        new Date(archivedSessionWhen(b)).getTime() -
        new Date(archivedSessionWhen(a)).getTime(),
    );
  const byProject = new Map<string | null, SessionRow[]>();
  for (const s of archived) {
    const key =
      s.projectId && projects.some((p) => p.id === s.projectId)
        ? s.projectId
        : null;
    const list = byProject.get(key) ?? [];
    list.push(s);
    byProject.set(key, list);
  }
  const groups: ArchivedProjectGroup[] = [];
  for (const p of projects) {
    const list = byProject.get(p.id);
    if (list?.length) {
      groups.push({ id: p.id, name: p.name, sessions: list });
    }
  }
  const orphan = byProject.get(null);
  if (orphan?.length) {
    groups.push({ id: null, name: orphanName, sessions: orphan });
  }
  return groups;
}
