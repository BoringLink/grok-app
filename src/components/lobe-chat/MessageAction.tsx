/**
 * Compact chat hover action — Codex tip + optional copy→check feedback.
 * MessageRegenerateButton: one-click regenerate with the composer-selected model.
 */

import {
  useCallback,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { IconCheck, IconCopy, IconRefresh } from "@/components/icons";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export function MessageActionButton({
  label,
  ariaLabel,
  onClick,
  disabled,
  children,
  className,
  onContextMenu,
}: {
  label: string;
  ariaLabel?: string;
  onClick?: () => void;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
  onContextMenu?: (e: ReactMouseEvent) => void;
}) {
  return (
    <Tip label={label} disabled={disabled || !label}>
      <button
        type="button"
        className={cn("lobe-chat-action", className)}
        aria-label={ariaLabel ?? label}
        disabled={disabled}
        onClick={onClick}
        onContextMenu={onContextMenu}
      >
        {children}
      </button>
    </Tip>
  );
}

export function MessageCopyButton({
  text,
  copyLabel,
  copiedLabel = "OK",
  /** Optional idle icon (default copy glyph). Use for “copy link”. */
  idleIcon,
}: {
  text: string;
  copyLabel: string;
  copiedLabel?: string;
  idleIcon?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  const onCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timer.current != null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1200);
    } catch {
      /* ignore */
    }
  }, [text]);

  return (
    <MessageActionButton
      label={copied ? copiedLabel : copyLabel}
      ariaLabel={copyLabel}
      onClick={() => void onCopy()}
      className={copied ? "is-copied" : undefined}
    >
      {copied ? (
        <IconCheck size={15} />
      ) : (
        (idleIcon ?? <IconCopy size={15} />)
      )}
    </MessageActionButton>
  );
}

export function MessageRegenerateButton({
  label,
  disabled,
  onRegenerate,
  onPrimary,
  iconSize = 15,
}: {
  /** Action tip (one-click regenerate). */
  label: string;
  disabled?: boolean;
  /** Regenerate with the model currently selected in the composer. */
  onRegenerate: () => void;
  /**
   * Icon click override. Used when a dropped-connection error should continue,
   * not rewind.
   */
  onPrimary?: () => void;
  iconSize?: number;
}) {
  const onClick = useCallback(() => {
    if (disabled) return;
    if (onPrimary) {
      onPrimary();
      return;
    }
    onRegenerate();
  }, [disabled, onPrimary, onRegenerate]);

  return (
    <MessageActionButton label={label} disabled={disabled} onClick={onClick}>
      <IconRefresh size={iconSize} />
    </MessageActionButton>
  );
}
