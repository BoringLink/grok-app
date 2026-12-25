/**
 * Inline turn-error row (soft pill + Retry). Shared by assistant turn errors
 * and error/breakdown end-of-turn markers so errors never render as hint chips.
 */

import type { createT } from "@/i18n";
import { HighlightedText } from "@/components/HighlightedText";
import { MessageRegenerateButton } from "./MessageAction";

export function TurnErrorNotice({
  messageId,
  text,
  tr,
  findQuery,
  findHit,
  findCurrent,
  findActiveOccurrence,
  isNodeFocus,
  canRetry,
  canRegenerate,
  onRetry,
}: {
  messageId: string;
  text: string;
  tr: ReturnType<typeof createT>;
  findQuery: string;
  findHit: boolean;
  findCurrent: boolean;
  findActiveOccurrence: number | null;
  isNodeFocus: boolean;
  canRetry: boolean;
  canRegenerate: boolean;
  onRetry: () => void;
}) {
  return (
    <div
      className={
        "lobe-chat-error" +
        (findHit ? " lobe-chat-item--find-hit" : "") +
        (findCurrent ? " lobe-chat-item--find-current" : "") +
        (isNodeFocus ? " lobe-chat-item--node-focus" : "")
      }
      role="status"
      data-testid="chat-turn-error"
      data-message-id={messageId}
    >
      <div className="lobe-chat-error__pill">
        <span className="lobe-chat-error__icon" aria-hidden>
          ℹ
        </span>
        <span className="lobe-chat-error__text">
          {findQuery.trim() ? (
            <HighlightedText
              text={text}
              query={findQuery}
              activeOccurrence={findCurrent ? findActiveOccurrence : null}
            />
          ) : (
            text
          )}
        </span>
        {canRetry ? (
          <span className="lobe-chat-error__actions">
            <MessageRegenerateButton
              label={tr("error.action.retry")}
              disabled={!canRegenerate}
              iconSize={14}
              onRegenerate={() => {
                if (!canRegenerate) return;
                onRetry();
              }}
            />
          </span>
        ) : null}
      </div>
    </div>
  );
}
