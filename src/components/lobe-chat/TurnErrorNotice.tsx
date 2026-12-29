/**
 * Inline turn-error row. Failed state is distinct from host recovery:
 * the turn is over, the reply so far is kept, and Retry is the next action.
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
      role="alert"
      data-testid="chat-turn-error"
      data-message-id={messageId}
    >
      <div className="lobe-chat-error__pill">
        <span className="lobe-chat-error__icon" aria-hidden>
          !
        </span>
        <span className="lobe-chat-error__copy">
          <span className="lobe-chat-error__kicker">{tr("error.failed.label")}</span>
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
