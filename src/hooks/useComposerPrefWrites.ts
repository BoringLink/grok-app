import { useCallback, useLayoutEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { MessageKey } from "@/i18n";
import * as api from "@/lib/api";
import type { ComposerPrefs } from "@/lib/api";
import { queueComposerPreferenceApply } from "@/lib/composerPrefsBarrier";

type Translate = (key: MessageKey) => string;

/** 串行保存 composer 的 permissionPolicy，并在目标上下文仍有效时更新状态。 */
export function useComposerPrefWrites(opts: {
  projectId: string | null | undefined;
  sessionId: string | null | undefined;
  setPolicy: Dispatch<SetStateAction<string>>;
  queueRef: MutableRefObject<Promise<void>>;
  showToast: (message: string, ms?: number) => void;
  translate: Translate;
  onSaved?: (projectId: string | null, prefs: ComposerPrefs) => void;
}): {
  persistPolicy: (policy: string) => void;
} {
  const targetRef = useRef({
    projectId: opts.projectId ?? null,
    sessionId: opts.sessionId ?? null,
  });
  const onSavedRef = useRef(opts.onSaved);
  const generationRef = useRef(0);
  useLayoutEffect(() => {
    onSavedRef.current = opts.onSaved;
  }, [opts.onSaved]);
  useLayoutEffect(() => {
    const projectId = opts.projectId ?? null;
    const sessionId = opts.sessionId ?? null;
    const targetChanged =
      targetRef.current.projectId !== projectId ||
      targetRef.current.sessionId !== sessionId;
    if (targetChanged) generationRef.current += 1;
    targetRef.current = { projectId, sessionId };
  }, [opts.projectId, opts.sessionId]);
  const reportError = useCallback(
    (error: unknown) => {
      console.warn("composer permissionPolicy save failed", {
        projectId: opts.projectId ?? null,
        sessionId: opts.sessionId ?? null,
        error,
      });
      opts.showToast(opts.translate("error.deck.generic.problem"), 4000);
    },
    [opts.projectId, opts.sessionId, opts.showToast, opts.translate],
  );
  const persistPolicy = useCallback(
    (value: string) => {
      const projectId = opts.projectId ?? null;
      const sessionId = opts.sessionId ?? null;
      const generation = generationRef.current;
      if (!api.isTauri()) {
        opts.setPolicy(value);
        return;
      }
      let saved = false;
      let persistedValue = value;
      const write = queueComposerPreferenceApply(
        opts.queueRef.current,
        async () => {
          const prefs = await api.composerPrefsSet({
            projectId,
            sessionId,
            permissionPolicy: value,
          });
          persistedValue = prefs.permissionPolicy;
          saved = true;
          onSavedRef.current?.(projectId, prefs);
        },
        (error) => {
          if (generationRef.current === generation) reportError(error);
          else
            console.warn("stale composer permissionPolicy save failed", {
              projectId,
              sessionId,
              error,
            });
        },
      );
      opts.queueRef.current = write;
      void write.then(() => {
        if (
          !saved ||
          generationRef.current !== generation ||
          targetRef.current.projectId !== projectId ||
          targetRef.current.sessionId !== sessionId
        ) {
          return;
        }
        opts.setPolicy(persistedValue);
      });
    },
    [opts.projectId, opts.queueRef, opts.sessionId, opts.setPolicy, reportError],
  );
  return { persistPolicy };
}
