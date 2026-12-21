/**
 * useTaskSessionChips — session id → `T-n` chip for the sidebar rows.
 *
 * Reads the claimed, unfinished tasks of the given local projects from the
 * host and reads again on every `tasks://changed`. The returned map keeps its
 * identity while the chips are unchanged, so memoized rows do not re-render.
 */

import { useEffect, useMemo, useState } from "react";
import * as api from "@/lib/api";
import { createT, type Locale } from "@/i18n";
import {
  buildTaskSessionChips,
  taskSessionChipsSignature,
  type TaskSessionChip,
} from "@/lib/projectTasks";

const NO_CHIPS: ReadonlyMap<string, TaskSessionChip> = new Map();

function keepIfSame(
  prev: ReadonlyMap<string, TaskSessionChip>,
  next: ReadonlyMap<string, TaskSessionChip>,
): ReadonlyMap<string, TaskSessionChip> {
  return taskSessionChipsSignature(prev) === taskSessionChipsSignature(next) ? prev : next;
}

export function useTaskSessionChips(
  projectPaths: readonly string[],
  locale: Locale,
): ReadonlyMap<string, TaskSessionChip> {
  const available = api.isDesktopHost();
  const pathsKey = useMemo(
    () => [...new Set(projectPaths.map((p) => p.trim()).filter(Boolean))].sort().join("\n"),
    [projectPaths],
  );
  const [chips, setChips] = useState<ReadonlyMap<string, TaskSessionChip>>(NO_CHIPS);

  useEffect(() => {
    if (!available || !pathsKey) {
      setChips(NO_CHIPS);
      return;
    }
    const paths = pathsKey.split("\n");
    const tr = createT(locale);
    let disposed = false;
    let seq = 0;
    let unlisten: (() => void) | null = null;
    const read = () => {
      const mine = ++seq;
      api
        .tasksSessionClaims(paths)
        .then((claims) => {
          if (disposed || mine !== seq) return;
          const next = claims.length === 0 ? NO_CHIPS : buildTaskSessionChips(claims, tr);
          setChips((prev) => keepIfSame(prev, next));
        })
        .catch(() => undefined);
    };
    read();
    void api
      .onTasksChanged(() => read())
      .then((un) => {
        if (disposed) un();
        else unlisten = un;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [available, pathsKey, locale]);

  return chips;
}
