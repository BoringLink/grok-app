import { useCallback, useSyncExternalStore } from "react";
import {
  worktreeCollectStore,
  type WorktreeCollectStateSnapshot,
} from "@/lib/worktreeCollectStatus";

/** Subscribe to the shared worktree collection progress snapshot. */
export function useWorktreeCollectStatus(): WorktreeCollectStateSnapshot & {
  isPathBusy: (path: string | null | undefined) => boolean;
  isSessionBusy: (sessionId: string | null | undefined) => boolean;
} {
  const snapshot = useSyncExternalStore(
    (listener) => worktreeCollectStore.subscribe(listener),
    () => worktreeCollectStore.getSnapshot(),
    () => worktreeCollectStore.getSnapshot(),
  );
  const isPathBusy = useCallback(
    (path: string | null | undefined) => worktreeCollectStore.isPathCollecting(path),
    [],
  );
  const isSessionBusy = useCallback(
    (sessionId: string | null | undefined) =>
      worktreeCollectStore.isSessionCollecting(sessionId),
    [],
  );
  return { ...snapshot, isPathBusy, isSessionBusy };
}
