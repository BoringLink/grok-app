/**
 * Host-side session removal (archived purge, task discard) refreshes the
 * catalog through `sessions://changed`. Mirror the local cleanup the sidebar
 * delete path already does: drop caches, terminals, queues, and leave a
 * viewing chat that no longer exists.
 */
import { useEffect, useRef, type RefObject } from "react";
import * as api from "@/lib/api";
import type { ChatMessage } from "@/lib/session";
import type { SessionPlanState } from "@/lib/planSession";
import type { Project, SessionRow } from "@/lib/app/sidebarModels";
import {
  shouldToastArchivedPurge,
  vanishedSessionIds,
} from "@/lib/vanishedSessions";
import type { MessageKey } from "@/i18n";

export function useVanishedSessions(opts: {
  sessions: readonly SessionRow[];
  projects: readonly Project[];
  viewingSessionId: string | null;
  viewingSessionIdRef: RefObject<string | null>;
  messagesBySessionRef: RefObject<Map<string, ChatMessage[]>>;
  planBySessionRef: RefObject<Map<string, SessionPlanState>>;
  clearPendingGates: (sessionId?: string | null) => void;
  closeSessionTerminals: (sessionIds: string[]) => void;
  dropSessions: (sessionIds: Iterable<string>) => void;
  newChat: (
    project: Project | null,
    opts?: { switchToChat?: boolean },
  ) => Promise<void> | void;
  showToast: (message: string) => void;
  tr: (key: MessageKey, vars?: Record<string, string>) => string;
  notifyPurge?: boolean;
}) {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const prevRowsRef = useRef<SessionRow[] | null>(null);

  useEffect(() => {
    const c = optsRef.current;
    const prev = prevRowsRef.current;
    prevRowsRef.current = c.sessions.slice();
    const goneIds = vanishedSessionIds(
      prev ? new Set(prev.map((s) => s.id)) : null,
      c.sessions.map((s) => s.id),
    );
    if (!goneIds.length || !prev) return;
    const gone = new Set(goneIds);
    const viewing = c.viewingSessionId ?? c.viewingSessionIdRef.current;
    const viewingRow = viewing
      ? prev.find((s) => s.id === viewing && gone.has(s.id))
      : undefined;
    for (const id of goneIds) {
      c.messagesBySessionRef.current.delete(id);
      c.planBySessionRef.current.delete(id);
      c.clearPendingGates(id);
    }
    c.closeSessionTerminals(goneIds);
    c.dropSessions(goneIds);
    if (viewingRow) {
      const proj = viewingRow.projectId
        ? c.projects.find((p) => p.id === viewingRow.projectId) ?? null
        : null;
      void (async () => {
        await c.newChat(proj, { switchToChat: true });
        const still = c.viewingSessionIdRef.current;
        if (still && gone.has(still)) {
          await c.newChat(null, { switchToChat: true });
        }
      })();
    }
  }, [opts.sessions]);

  useEffect(() => {
    if (!api.hasHost() || opts.notifyPurge === false) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let lastToastedAtMs = 0;
    const toastPurge = (
      count: number,
      atMs: number,
      fromEvent: boolean,
    ) => {
      if (cancelled) return;
      if (
        !shouldToastArchivedPurge({
          count,
          atMs,
          nowMs: Date.now(),
          lastToastedAtMs,
          fromEvent,
        })
      ) {
        return;
      }
      if (atMs > 0) lastToastedAtMs = atMs;
      const c = optsRef.current;
      c.showToast(
        count === 1
          ? c.tr("session.archivedPurgedOne")
          : c.tr("session.archivedPurgedMany", { n: String(count) }),
      );
    };
    void (async () => {
      const un = await api.listen<{ count?: number; atMs?: number }>(
        "sessions://archived_purged",
        (payload) => {
          toastPurge(Number(payload?.count ?? 0), Number(payload?.atMs ?? 0), true);
        },
      );
      if (cancelled) {
        un();
        return;
      }
      unlisten = un;
      const last = await api.sessionsLastArchivedPurge();
      toastPurge(Number(last?.count ?? 0), Number(last?.atMs ?? 0), false);
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [opts.notifyPurge]);
}
