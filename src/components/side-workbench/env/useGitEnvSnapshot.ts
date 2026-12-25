/**
 * Session/workspace git snapshot for the overview rows (branch + dirty count).
 * Loaded when the panel opens; PR state lives in `EnvChangeRequestBlock`.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "@/lib/api";
import type { GitEnvSnapshot } from "./types";

function emptySnapshot(isGit: boolean): GitEnvSnapshot {
  return { branch: null, dirtyCount: 0, isGit, loading: false };
}

export function useGitEnvSnapshot(opts: {
  active: boolean;
  projectPath: string | null;
  isGitProject: boolean;
  branchProp?: string | null;
  sshAlias?: string | null;
}): GitEnvSnapshot {
  const { active, projectPath, isGitProject, branchProp, sshAlias } = opts;
  const remote = !!(sshAlias || "").trim();
  const [snap, setSnap] = useState<GitEnvSnapshot>(() =>
    emptySnapshot(isGitProject && !remote),
  );
  const genRef = useRef(0);

  const load = useCallback(async () => {
    const path = (projectPath || "").trim();
    const gen = ++genRef.current;
    if (remote) {
      // git_status reads local disk — never probe a remote cwd locally.
      setSnap(emptySnapshot(false));
      return;
    }
    if (!path || !api.isTauri()) {
      setSnap(emptySnapshot(isGitProject));
      return;
    }
    setSnap((prev) => ({
      ...prev,
      isGit: prev.isGit || isGitProject,
      branch: branchProp?.trim() || prev.branch,
      loading: true,
    }));
    try {
      const status = await api.gitStatus(path);
      if (gen !== genRef.current) return;
      setSnap({
        branch: (status?.branch || "").trim() || branchProp?.trim() || null,
        dirtyCount: Array.isArray(status?.files) ? status.files.length : 0,
        isGit: !!status?.available,
        loading: false,
      });
    } catch {
      if (gen !== genRef.current) return;
      setSnap({
        branch: branchProp?.trim() || null,
        dirtyCount: 0,
        isGit: false,
        loading: false,
      });
    }
  }, [branchProp, isGitProject, projectPath, remote]);

  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      void load();
    }, 15_000);
    const onVisible = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "visible"
      ) {
        void load();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, load]);

  useEffect(() => {
    if (!active) {
      genRef.current += 1;
    }
  }, [active]);

  return snap;
}
