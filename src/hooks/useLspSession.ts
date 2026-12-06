import { useEffect, useState } from "react";
import {
  lspSessionManager,
  type LspSessionLease,
  type LspSessionRequest,
} from "@/lib/codeIntel/lspSession";

type LeaseState = { key: string; lease: LspSessionLease | null };

export function useLspSession(request: LspSessionRequest): LspSessionLease | null {
  const { enabled, oversized, path, projectPath, remote, truncated } = request;
  const key = `${projectPath}\u0000${path}`;
  const [state, setState] = useState<LeaseState | null>(null);

  useEffect(() => {
    let active = true;
    let lease: LspSessionLease | null = null;
    let removeFailureListener = () => {};
    void lspSessionManager.acquire({
      enabled,
      oversized,
      path,
      projectPath,
      remote,
      truncated,
    }).then((nextLease) => {
      if (!active) {
        nextLease?.release();
        return;
      }
      lease = nextLease;
      if (!nextLease) {
        setState({ key, lease: null });
        return;
      }
      removeFailureListener = nextLease.onFailure(() => {
        setState((current) =>
          current?.key === key && current.lease === nextLease
            ? { key, lease: null }
            : current,
        );
      });
      setState({ key, lease: nextLease });
    }).catch((error: unknown) => {
      if (!active) return;
      console.warn("[code-intel] language server session unavailable", error);
      setState({ key, lease: null });
    });

    return () => {
      active = false;
      removeFailureListener();
      lease?.release();
    };
  }, [
    key,
    enabled,
    oversized,
    path,
    projectPath,
    remote,
    truncated,
  ]);

  return state?.key === key && enabled && !remote && !truncated && !oversized
    ? state.lease
    : null;
}
