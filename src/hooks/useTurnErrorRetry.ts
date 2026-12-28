import { useCallback, useRef } from "react";
import type { MessageKey } from "@/i18n";
import type { ChatMessage } from "@/lib/session";
import {
  buildRetryAfterErrorPrompt,
  type ContinueInterruptContext,
} from "@/lib/continueInterruptedTurn";
import {
  endOfTurnReasonForMessage,
  isErrorEndOfTurnMessageRow,
} from "@/lib/endOfTurn";
import type { ExecuteSendOpts } from "@/hooks/useComposerSend";

/**
 * Retry after a turn error or error/breakdown end-of-turn row: send the hidden
 * wake-up prompt and remove the inline error row only after the Host accepts
 * the send so a pre-dispatch failure keeps the error and Retry button visible.
 */
export function useTurnErrorRetry(opts: {
  canRetry: boolean;
  tr: (key: MessageKey) => string;
  showToast: (msg: string, ms?: number) => void;
  sessionId: string | null;
  sendContinue: (args: ExecuteSendOpts) => Promise<unknown>;
  patchSessionMessages: (
    sessionId: string,
    fn: (messages: ChatMessage[]) => ChatMessage[],
  ) => void;
  clearError: () => void;
  dismissErrorRow: (sessionId: string, messageId: string) => Promise<unknown>;
  /** Pending tool context from an interrupted turn (`host_exit` / `agent_exit`). */
  loadInterruptContext?: (
    sessionId: string,
  ) => Promise<ContinueInterruptContext | null>;
}) {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  return useCallback(async (message: ChatMessage) => {
    if (!message.isError && !isErrorEndOfTurnMessageRow(message)) return;
    const o = optsRef.current;
    if (!o.canRetry) {
      o.showToast(o.tr("message.regenerateBusy"));
      return;
    }
    const sessionId = o.sessionId;
    if (!sessionId) return;
    const reason = endOfTurnReasonForMessage(message);
    const interruptContext =
      (reason === "host_exit" || reason === "agent_exit") &&
      o.loadInterruptContext
        ? await o.loadInterruptContext(sessionId).catch(() => null)
        : null;
    const accepted = Boolean(
      await o.sendContinue({
        storedDisplay: o.tr("endOfTurn.continuePrompt"),
        att: [],
        goalMode: false,
        targetSessionId: sessionId,
        agentTextOverride: buildRetryAfterErrorPrompt({
          reason,
          interruptContext,
        }),
        hidden: true,
        injectedOrigin: "retry_continue",
      }),
    );
    if (!accepted) return;
    o.clearError();
    o.patchSessionMessages(sessionId, (rows) =>
      rows.filter((row) => row.id !== message.id),
    );
    void o.dismissErrorRow(sessionId, message.id).catch((error) => {
      console.warn("[session] failed to dismiss recovered turn error", error);
    });
  }, []);
}
