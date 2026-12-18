import { useEffect, useState } from "react";
import * as api from "@/lib/api";
import { PLAN_FILE_POLL_MS, type PlanFileRead } from "@/lib/planFile";

export type PlanFileState = {
  file: PlanFileRead | null;
  /** Last body read from the file; kept while polls report it unchanged. */
  fileBody: string | null;
  /** A readable file was seen for this session. */
  sawFile: boolean;
};

const EMPTY: PlanFileState = { file: null, fileBody: null, sawFile: false };

/**
 * Poll the session's plan file while mounted; unchanged files cost one stat
 * on the host. Stops on unmount / session change, pauses while the window is hidden.
 */
export function usePlanFile(sessionId: string | null | undefined): PlanFileState {
  const [state, setState] = useState<PlanFileState>(EMPTY);

  useEffect(() => {
    setState(EMPTY);
    const sid = (sessionId ?? "").trim();
    if (!sid) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let fingerprint: string | null = null;

    const tick = async () => {
      if (cancelled) return;
      if (typeof document === "undefined" || document.visibilityState !== "hidden") {
        try {
          const read = await api.sessionPlanFileRead(sid, fingerprint);
          if (cancelled) return;
          fingerprint = read.status === "ok" ? (read.fingerprint ?? null) : null;
          setState((prev) => ({
            file: read,
            fileBody:
              read.status !== "ok"
                ? null
                : read.changed
                  ? (read.body ?? "")
                  : prev.fileBody,
            sawFile: prev.sawFile || (read.status === "ok" && read.changed && !!read.body?.trim()),
          }));
        } catch (e) {
          if (cancelled) return;
          fingerprint = null;
          setState((prev) => ({
            ...prev,
            file: {
              status: "unreadable",
              path: prev.file?.path ?? null,
              displayPath: prev.file?.displayPath ?? null,
              changed: false,
              error: String(e),
            },
            fileBody: null,
          }));
        }
      }
      if (!cancelled) timer = setTimeout(() => void tick(), PLAN_FILE_POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [sessionId]);

  return state;
}
