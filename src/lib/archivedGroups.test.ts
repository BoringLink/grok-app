import { describe, expect, it } from "vitest";
import type { Project, SessionRow } from "@/lib/app/sidebarModels";
import { archivedSessionWhen, groupArchivedSessions } from "./archivedGroups";

function row(
  id: string,
  extra: Partial<SessionRow> = {},
): SessionRow {
  return {
    id,
    title: id,
    projectId: extra.projectId ?? "p1",
    updatedAt: extra.updatedAt ?? "2026-01-01T00:00:00Z",
    archived: extra.archived ?? true,
    archivedAt: extra.archivedAt,
    ...extra,
  };
}

const projects: Project[] = [
  {
    id: "p1",
    name: "One",
    path: "/p1",
    trusted: true,
    pathOk: true,
  },
];

describe("archivedSessionWhen", () => {
  it("prefers archivedAt over a later updatedAt", () => {
    expect(
      archivedSessionWhen({
        archivedAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
      }),
    ).toBe("2026-01-01T00:00:00Z");
  });

  it("falls back to updatedAt for legacy rows", () => {
    expect(
      archivedSessionWhen({ updatedAt: "2026-02-01T00:00:00Z" }),
    ).toBe("2026-02-01T00:00:00Z");
  });
});

describe("groupArchivedSessions", () => {
  it("sorts by archive clock and keeps live chats out", () => {
    const groups = groupArchivedSessions(
      [
        row("live", { archived: false, updatedAt: "2026-04-01T00:00:00Z" }),
        row("old", {
          archivedAt: "2026-01-02T00:00:00Z",
          updatedAt: "2026-03-20T00:00:00Z",
        }),
        row("fresh", {
          archivedAt: "2026-03-01T00:00:00Z",
          updatedAt: "2026-03-01T00:00:00Z",
        }),
      ],
      projects,
      "Default workspace",
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.sessions.map((s) => s.id)).toEqual(["fresh", "old"]);
  });
});
