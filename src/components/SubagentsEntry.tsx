/**
 * Title-header subagents entry.
 *
 * The badge counts the subagents running right now; the bubble lists every run
 * of the current session and opens the right-rail Subagents viewer on the
 * clicked one.
 *
 * Visibility follows the current session: it is shown while that session has
 * subagents and hidden when it has none. Each session keeps its own runs, so
 * switching away and back brings the entry back with them.
 */

import { useCallback, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconRobot } from "@/components/icons";
import { Tip } from "@/components/ui/tooltip";
import { createT, type Locale } from "@/i18n";
import { useSubagents } from "@/hooks/useSubagents";
import { useFloatingMenu } from "@/lib/floatingMenu";
import { useOpenPresence } from "@/lib/openPresence";
import {
  formatSubagentCount,
  formatSubagentDuration,
  formatSubagentTokens,
  subagentDisplayLabel,
  subagentDisplayStatus,
  subagentModelLabel,
  subagentStatusLabelKey,
  type SubagentRun,
} from "@/lib/session/subagents";
import { requestSubagentViewer } from "@/lib/subagentViewerRequest";

export type SubagentsEntryProps = {
  locale: Locale;
  /** Current chat session; runs are scoped to it. */
  sessionId: string | null;
};

/** True when the CLI reported any counter — an all-dash meta line is not shown. */
function hasCounters(run: SubagentRun): boolean {
  return (
    run.turnCount !== undefined ||
    run.toolCallCount !== undefined ||
    run.tokensUsed !== undefined ||
    run.durationMs !== undefined
  );
}

function SubagentRow({
  run,
  tr,
  locale,
  onOpen,
}: {
  run: SubagentRun;
  tr: ReturnType<typeof createT>;
  locale: Locale;
  onOpen: (subagentId: string) => void;
}) {
  const status = subagentDisplayStatus(run);
  const label = subagentDisplayLabel(run);
  // Only the identity parts the CLI supplied.
  const identity = [
    run.subagentType,
    run.model ? subagentModelLabel(run.model) : null,
    run.childSessionId,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <li>
      <button
        type="button"
        className="subagents-menu__row"
        data-testid={`subagents-row-${run.subagentId}`}
        onClick={() => onOpen(run.subagentId)}
      >
        <span
          className={`subagents-menu__dot subagents-menu__dot--${status}`}
          aria-hidden
        />
        <span className="subagents-menu__text">
          <span className="subagents-menu__line">
            <span className="subagents-menu__label" title={label}>
              {label}
            </span>
            <span className="subagents-menu__status">
              {tr(subagentStatusLabelKey(status))}
            </span>
          </span>
          {identity ? (
            <span className="subagents-menu__identity" title={identity}>
              {identity}
            </span>
          ) : null}
          {hasCounters(run) ? (
            <span className="subagents-menu__meta">
              {tr("tasks.subagentMeta", {
                turns: formatSubagentCount(run.turnCount),
                tools: formatSubagentCount(run.toolCallCount),
                tokens: formatSubagentTokens(run, locale),
                duration: formatSubagentDuration(run.durationMs),
              })}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

export function SubagentsEntry({ locale, sessionId }: SubagentsEntryProps) {
  const tr = useMemo(() => createT(locale), [locale]);
  const runs = useSubagents(sessionId);
  const runningCount = runs.filter(
    (run) => subagentDisplayStatus(run) === "running",
  ).length;
  const hasRuns = runs.length > 0;

  // The bubble belongs to the session it was opened for, so a session switch
  // dismisses it without an effect.
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const isOpen = openedFor === sessionId && hasRuns;
  const close = useCallback(() => setOpenedFor(null), []);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const presence = useOpenPresence(isOpen);
  const { pos, style, settled } = useFloatingMenu({
    open: presence.mounted,
    triggerRef,
    panelRef,
    onClose: close,
    placement: "down",
    // Chrome trailing control: hang the bubble so right edges match the icon.
    align: "end",
    minWidth: 300,
    estHeight: 320,
  });
  const entered = presence.entered && settled;

  const openViewer = useCallback(
    (subagentId: string) => {
      if (!sessionId) return;
      requestSubagentViewer({ sessionId, childId: subagentId });
      setOpenedFor(null);
    },
    [sessionId],
  );

  if (!hasRuns) return null;

  const label = tr("tasks.subagentsTitle");
  const fullLabel =
    runningCount > 0
      ? `${label} · ${tr("tasks.runningCount", { n: runningCount })}`
      : label;

  const panel = (
    <div
      ref={panelRef}
      className={
        "subagents-menu menu-panel context-menu" + (entered ? " is-open" : "")
      }
      style={style}
      role="dialog"
      aria-label={label}
      data-testid="subagents-menu"
    >
      <div className="subagents-menu__head">
        <span className="subagents-menu__title">{label}</span>
        {runningCount > 0 ? (
          <span className="subagents-menu__count">
            {tr("tasks.runningCount", { n: runningCount })}
          </span>
        ) : null}
      </div>
      <ul className="subagents-menu__list">
        {runs.map((run) => (
          <SubagentRow
            key={run.subagentId}
            run={run}
            tr={tr}
            locale={locale}
            onOpen={openViewer}
          />
        ))}
      </ul>
    </div>
  );

  return (
    <>
      <Tip label={fullLabel}>
        <button
          ref={triggerRef}
          type="button"
          className={"chrome-btn subagents-entry" + (isOpen ? " is-on" : "")}
          aria-label={fullLabel}
          aria-expanded={isOpen}
          data-testid="subagents-entry"
          onClick={() =>
            setOpenedFor((current) =>
              current === sessionId ? null : sessionId,
            )
          }
        >
          <IconRobot size={16} />
          {runningCount > 0 ? (
            <span className="subagents-entry__badge" data-testid="subagents-badge">
              {runningCount > 99 ? "99+" : runningCount}
            </span>
          ) : null}
        </button>
      </Tip>
      {presence.mounted && pos ? createPortal(panel, document.body) : null}
    </>
  );
}
