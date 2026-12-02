/**
 * Height fold shared by chat disclosure bodies (thinking, historical
 * fragments, phase steps, single tool steps).
 *
 * WKWebView only interpolates concrete px heights — `grid-template-rows:
 * 0fr/1fr` snaps there (see treeReveal.ts) — so the box is locked to px for
 * the duration of the move and allowed to settle to `auto` once open. JS
 * touches the box twice per toggle (one measure, one height write); the
 * interpolation itself is the CSS transition on `.chat-fold`.
 *
 * Children stay rendered one beat past the close transition so the fold
 * collapses the real content instead of an empty box.
 */

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { prefersReducedMotion } from "@/lib/paneSplitMotion";
import { useOpenPresence } from "@/lib/openPresence";
import { measureTreeRevealContent } from "@/lib/treeReveal";
import { cn } from "@/lib/utils";

/** Matches `--motion-fold` (tokens.css). */
export const FOLD_MS = 180;
/** Hold mounted a beat past the transition for its final frame. */
export const FOLD_PRESENCE_MS = FOLD_MS + 40;

function readReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return prefersReducedMotion(
    window.matchMedia("(prefers-reduced-motion: reduce)"),
  );
}

/**
 * Target height of the open fold. The box is a BFC (`display: flow-root`), so
 * the child's margins are part of its auto height but not of `scrollHeight`;
 * adding them keeps the settle-to-auto frame identical to the measured one.
 */
function measureFoldContent(box: HTMLElement): number {
  const child = box.firstElementChild as HTMLElement | null;
  const rect = child
    ? Math.round(child.getBoundingClientRect().height)
    : 0;
  if (rect <= 0) return measureTreeRevealContent(box);
  const style = window.getComputedStyle(child as HTMLElement);
  return (
    rect +
    (Number.parseFloat(style.marginTop) || 0) +
    (Number.parseFloat(style.marginBottom) || 0)
  );
}

/**
 * Whether a folding body should still be rendered. True while open and for
 * `FOLD_PRESENCE_MS` after closing, so the close animation has content.
 */
export function useFoldMounted(open: boolean): boolean {
  return useOpenPresence(open, true, FOLD_PRESENCE_MS).mounted;
}

export function FoldBody({
  open,
  mounted,
  className,
  children,
}: {
  /** Desired state of the disclosure. */
  open: boolean;
  /** From `useFoldMounted`; children are rendered by the caller. */
  mounted: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const motionRef = useRef<"open" | "close" | null>(null);
  const wasOpenRef = useRef(open);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    motionRef.current = null;

    if (readReducedMotion()) {
      box.style.height = open ? "" : "0px";
      return;
    }

    // First paint is already closed — nothing to fold, do not animate in.
    if (!open && !wasOpen) {
      box.style.height = "0px";
      return;
    }

    // Paint the start frame before this commit is visible: 0 when opening,
    // the current visual height when closing (auto → 0 would snap).
    if (open) {
      box.style.height = "0px";
      motionRef.current = "open";
      return;
    }
    const from =
      Math.round(box.getBoundingClientRect().height) ||
      measureTreeRevealContent(box);
    box.style.height = `${from}px`;
    motionRef.current = "close";
  }, [open, mounted]);

  useEffect(() => {
    const motion = motionRef.current;
    const box = boxRef.current;
    if (!motion || !box) return;

    const raf = window.requestAnimationFrame(() => {
      box.style.height = motion === "open" ? `${measureFoldContent(box)}px` : "0px";
    });
    const settle = window.setTimeout(() => {
      // Settle to auto so a still-streaming body keeps flowing freely.
      if (motion === "open" && box.isConnected) box.style.height = "";
    }, FOLD_MS + 24);

    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(settle);
    };
  }, [open, mounted]);

  return (
    <div
      ref={boxRef}
      className={cn("chat-fold", className)}
      aria-hidden={!open || undefined}
      inert={!open || undefined}
      data-fold-open={open ? "1" : "0"}
    >
      {children}
    </div>
  );
}
