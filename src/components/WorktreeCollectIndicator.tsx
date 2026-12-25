/**
 * Loading indicator while the host collects a session's worktree on archive /
 * delete. Two variants:
 * - `chip` — inline badge next to the composer branch chip / inside worktree rows.
 * - `pill` — self-contained status card portaled to `document.body` so it stays
 *   visible after the archived chat's worktree chip unmounts (or on Settings).
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  createT,
  isLocaleCatalogReady,
  loadLocaleCatalog,
  resolveLocale,
  type Locale,
} from "@/i18n";
import { IconAlertTriangle, IconCheck, IconClose } from "@/components/icons";
import { Spinner } from "@/components/ui/spinner";
import {
  WORKTREE_COLLECT_DONE_VISIBLE_MS,
  pathBasename,
  sanitizeCollectDetail,
  worktreeCollectStore,
} from "@/lib/worktreeCollectStatus";
import { useWorktreeCollectStatus } from "@/hooks/useWorktreeCollectStatus";

/** Lightweight presentational chip spinner (no store subscription / timers). */
export function WorktreeCollectChipSpinner({ label }: { label: string }) {
  return (
    <span
      className="wt-collect-chip"
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label={label}
      title={label}
    >
      <Spinner variant="ring" size={12} className="wt-collect-chip__spinner" />
    </span>
  );
}

type IndicatorProps = {
  locale?: Locale | string;
  variant?: "chip" | "pill";
  /** Only show chip when this specific worktree path is being collected. */
  path?: string | null;
  /** Injected for tests; defaults to the shared store's dismiss. */
  dismissAction?: () => void;
};

export function WorktreeCollectIndicator({
  locale,
  variant = "pill",
  path = null,
  dismissAction,
}: IndicatorProps) {
  const resolvedLocale = locale
    ? resolveLocale(locale)
    : resolveLocale(
        typeof document !== "undefined"
          ? document.documentElement.lang
          : undefined,
      );
  const [catalogTick, setCatalogTick] = useState(0);
  useEffect(() => {
    if (variant !== "pill" || isLocaleCatalogReady(resolvedLocale)) return;
    let cancelled = false;
    void loadLocaleCatalog(resolvedLocale)
      .then(() => {
        if (!cancelled) setCatalogTick((n) => n + 1);
      })
      .catch((err) => {
        console.warn("[worktree-collect] locale catalog load failed", err);
      });
    return () => {
      cancelled = true;
    };
  }, [variant, resolvedLocale]);
  const tr = useMemo(() => {
    void catalogTick;
    return createT(resolvedLocale);
  }, [resolvedLocale, catalogTick]);
  const snapshot = useWorktreeCollectStatus();
  const dismiss = useCallback(() => {
    if (dismissAction) dismissAction();
    else worktreeCollectStore.dismissOutcome();
  }, [dismissAction]);

  const relevantItems = useMemo(() => {
    if (!path) return snapshot.items;
    const needle = path.trim().toLowerCase().replace(/\/+$/, "");
    return snapshot.items.filter(
      (item) => item.path.trim().toLowerCase().replace(/\/+$/, "") === needle,
    );
  }, [path, snapshot.items]);

  const isBusy = relevantItems.length > 0;

  // Brief completion feedback: auto-dismiss success after ~2.5s (pill only).
  useEffect(() => {
    if (
      variant !== "pill" ||
      isBusy ||
      !snapshot.outcome ||
      snapshot.outcome.kind !== "removed"
    ) {
      return;
    }
    const id = window.setTimeout(dismiss, WORKTREE_COLLECT_DONE_VISIBLE_MS);
    return () => window.clearTimeout(id);
  }, [variant, isBusy, snapshot.outcome, dismiss]);

  if (variant === "chip") {
    if (!isBusy) return null;
    return <WorktreeCollectChipSpinner label={tr("worktreeCollect.chipBusy")} />;
  }

  let content: React.ReactNode = null;
  if (isBusy) {
    const done = Math.max(0, snapshot.batchTotal - snapshot.activeCount);
    const total = Math.max(snapshot.batchTotal, snapshot.activeCount);
    const text =
      total > 1
        ? tr("worktreeCollect.progress", {
            done: String(Math.min(total, done + 1)),
            total: String(total),
          })
        : tr("worktreeCollect.collecting");
    const firstPath = relevantItems[0]?.path ?? null;
    const name = pathBasename(firstPath);
    content = (
      <div
        className="wt-collect-pill wt-collect-pill--busy"
        role="status"
        aria-live="polite"
        aria-busy="true"
      >
        <Spinner variant="ring" size={14} className="wt-collect-pill__icon" />
        <span className="wt-collect-pill__text">{text}</span>
        {name ? (
          <span className="wt-collect-pill__name" title={name}>
            {name}
          </span>
        ) : null}
      </div>
    );
  } else if (snapshot.outcome) {
    const outcome = snapshot.outcome;
    const name = pathBasename(outcome.path);
    const multipleRemoved =
      (outcome.removedCount ?? 0) > 1 && !outcome.failedCount;
    if (outcome.kind === "removed") {
      content = (
        <div
          className="wt-collect-pill wt-collect-pill--done"
          role="status"
          aria-live="polite"
        >
          <IconCheck size={14} className="wt-collect-pill__icon" aria-hidden />
          <span className="wt-collect-pill__text">
            {multipleRemoved
              ? tr("worktreeCollect.collectedMany", {
                  count: String(outcome.removedCount),
                })
              : tr("worktreeCollect.collected")}
          </span>
          {name && !multipleRemoved ? (
            <span className="wt-collect-pill__name">{name}</span>
          ) : null}
        </div>
      );
    } else {
      const detail = sanitizeCollectDetail(outcome.detail, outcome.path);
      // Never interpolate a raw machine token like "cancelled" / "interrupted".
      const reason =
        detail && outcome.reason === "remove-failed"
          ? detail
          : tr("worktreeCollect.reasonDirtyOrLocked");
      const message =
        outcome.kind === "timeout"
          ? name
            ? tr("worktreeCollect.timeoutNamed", { name })
            : tr("worktreeCollect.timeoutGeneric")
          : name
            ? tr("worktreeCollect.failedNamed", { name, reason })
            : tr("worktreeCollect.failedGeneric", { reason });
      content = (
        <div
          className="wt-collect-pill wt-collect-pill--error"
          role="alert"
          aria-busy="false"
        >
          <IconAlertTriangle size={14} className="wt-collect-pill__icon" aria-hidden />
          <span className="wt-collect-pill__text">{message}</span>
          <button
            type="button"
            className="wt-collect-pill__close"
            onClick={dismiss}
            aria-label={tr("common.close")}
            title={tr("common.close")}
          >
            <IconClose size={12} aria-hidden />
          </button>
        </div>
      );
    }
  }

  if (!content) return null;
  if (typeof document === "undefined") return content;
  return createPortal(
    <div
      className="wt-collect-pill-anchor"
      onMouseDown={(e) => e.stopPropagation()}
    >
      {content}
    </div>,
    document.body,
  );
}
