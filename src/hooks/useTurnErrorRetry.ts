import { useCallback, useRef } from "react";
import type { MessageKey } from "@/i18n";
import type { ChatMessage } from "@/lib/session";
import { buildContinueAfterErrorPrompt } from "@/lib/continueInterruptedTurn";
import type { ExecuteSendOpts } from "@/hooks/useComposerSend";

/**
 * Retry after a turn error: discard the inline error row and send the
 * assistant a hidden wake-up prompt to continue the user's last request.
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
}) {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  return useCallback(async (message: ChatMessage) => {
    if (!message.isError) return;
    const o = optsRef.current;
    if (!o.canRetry) {
      o.showToast(o.tr("message.regenerateBusy"));
      return;
    }
    const sid = o.sessionId;
    if (!sid) return;
    o.patchSessionMessages(sid, (m) =>
      m.filter((row) => row.id !== message.id),
    );
    o.clearError();
    void o.dismissErrorRow(sid, message.id).catch(() => {});
    await o.sendContinue({
      storedDisplay: o.tr("endOfTurn.continuePrompt"),
      att: [],
      goalMode: false,
      targetSessionId: sid,
      agentTextOverride: buildContinueAfterErrorPrompt(),
      hidden: true,
      injectedOrigin: "retry_continue",
    });
  }, []);
}
