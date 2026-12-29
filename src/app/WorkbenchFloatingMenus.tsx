/**
 * Floating project/session + composer context menus.
 */
import type { Dispatch, SetStateAction } from "react";
import { ContextMenu, type ContextMenuItem } from "@/components/ContextMenu";
import { buildProjectContextMenuItems, type WorkbenchProjectContextMenuProps } from "@/app/WorkbenchProjectContextMenu";
import { buildSessionContextMenuItems, type WorkbenchSessionContextMenuProps } from "@/app/WorkbenchSessionContextMenu";
import { useRowActionShortcuts } from "@/hooks/useRowActionShortcuts";
import * as api from "@/lib/api";
import { isGeneralProject } from "@/lib/app/sidebarModels";
import type { RowActionId, RowActionTarget } from "@/lib/rowActionShortcuts";

export type WorkbenchFloatingMenusProps =
  WorkbenchProjectContextMenuProps &
    WorkbenchSessionContextMenuProps & {
      composerCtxItems: ContextMenuItem[];
      composerCtxMenu: { x: number; y: number } | null;
      setComposerCtxMenu: Dispatch<
        SetStateAction<{ x: number; y: number } | null>
      >;
    };

export function WorkbenchFloatingMenus(p: WorkbenchFloatingMenusProps) {
  const {
    composerCtxItems,
    composerCtxMenu,
    ctxMenu,
    setComposerCtxMenu,
    setCtxMenu,
  } = p;
  const kind = ctxMenu?.kind;
  const items =
    kind === "session" || kind === "session-move"
      ? buildSessionContextMenuItems(p)
      : buildProjectContextMenuItems(p);

  useRowActionShortcuts({
    selectMode: p.sessionSelectMode,
    onAction: (target: RowActionTarget, action: RowActionId): boolean => {
      if (target.kind === "session") {
        const row = p.sessions.find((s) => s.id === target.id);
        if (!row) return false;
        switch (action) {
          case "rename":
            p.renameSession(row);
            return true;
          case "pin":
            void p.pinSession(row, !row.pinned);
            return true;
          case "archive":
            void p.archiveSession(row, !row.archived);
            return true;
          case "fork":
            p.confirmForkSession(row);
            return true;
          case "delete":
            p.deleteSessionConfirm(row);
            return true;
        }
        return false;
      }
      if (target.kind !== "project") return false;
      const proj = p.projects.find((x) => x.id === target.id);
      if (!proj) return false;
      if (action === "pin") {
        void api
          .projectSetPinned(proj.id, !proj.pinned)
          .then(() => p.refreshProjects());
        return true;
      }
      if (isGeneralProject(proj)) return false;
      if (action === "rename") {
        p.renameProject(proj);
        return true;
      }
      if (action === "delete") {
        p.removeProjectFromApp(proj);
        return true;
      }
      return false;
    },
  });

  return (
    <>
      <ContextMenu
        open={!!ctxMenu && items.length > 0}
        x={ctxMenu?.x ?? 0}
        y={ctxMenu?.y ?? 0}
        onClose={() => setCtxMenu(null)}
        items={items}
        estimatedHeight={
          ctxMenu?.kind === "session"
            ? 520
            : ctxMenu?.kind === "project-policy"
              ? 280
              : 240
        }
      />
      <ContextMenu
        open={!!composerCtxMenu}
        x={composerCtxMenu?.x ?? 0}
        y={composerCtxMenu?.y ?? 0}
        onClose={() => setComposerCtxMenu(null)}
        items={composerCtxItems}
        estimatedHeight={88}
      />
    </>
  );
}
