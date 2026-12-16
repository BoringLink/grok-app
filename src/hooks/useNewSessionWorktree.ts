/**
 * New-session worktree option + draft worktree binding.
 *
 * Owns the per-workspace "give this chat its own worktree" choice and the
 * worktree a not-yet-sent draft was pointed at. Lives outside the App shell
 * so AppWorkbench only wires it.
 */
import { useCallback, useRef, useState } from "react";
import {
  isNewSessionWorktreeEnabled,
  loadNewSessionWorktreeChoices,
  normalizeDraftWorktree,
  saveNewSessionWorktreeChoice,
  newSessionWorktreeKey,
  type DraftWorktreeBinding,
  type NewSessionWorktreeOption,
} from "@/lib/newSessionWorktree";

/** 草稿绑定连同它所属的 workspace key 一起存：换 workspace 的那一帧也不会串用。 */
type DraftWorktreeState = {
  key: string;
  binding: DraftWorktreeBinding | null;
};

export function useNewSessionWorktree(opts: {
  projectId: string | null | undefined;
}) {
  const key = newSessionWorktreeKey(opts.projectId);
  const [choices, setChoices] = useState<Record<string, boolean>>(() =>
    loadNewSessionWorktreeChoices(),
  );
  const [draftState, setDraftState] = useState<DraftWorktreeState>({
    key,
    binding: null,
  });

  const createWorktree = isNewSessionWorktreeEnabled(choices, opts.projectId);
  const draftWorktree = draftState.key === key ? draftState.binding : null;

  const setCreateWorktree = useCallback(
    (next: boolean) => {
      setChoices(saveNewSessionWorktreeChoice(opts.projectId, next));
    },
    [opts.projectId],
  );

  const setDraftWorktree = useCallback(
    (path: string | null | undefined, branch: string | null | undefined) => {
      setDraftState({ key, binding: normalizeDraftWorktree(path, branch) });
    },
    [key],
  );

  const clearDraftWorktree = useCallback(
    (path?: string) => {
      setDraftState((prev) => {
        if (prev.key !== key) return prev;
        if (path && prev.binding && prev.binding.path !== path) return prev;
        return { key, binding: null };
      });
    },
    [key],
  );

  // 发送路径在异步回调里读取，必须拿到最新值而不是闭包里的旧渲染。
  const optionRef = useRef<NewSessionWorktreeOption>({
    createWorktree,
    draftWorktree,
  });
  optionRef.current = { createWorktree, draftWorktree };

  const getOption = useCallback(() => optionRef.current, []);

  return {
    createWorktree,
    setCreateWorktree,
    draftWorktree,
    setDraftWorktree,
    clearDraftWorktree,
    getOption,
  };
}
