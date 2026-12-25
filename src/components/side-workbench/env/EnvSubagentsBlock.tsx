/**
 * Subagents block: the current chat's subagent runs inside the environment
 * panel. The block appears only while the chat has runs; clicking a row opens
 * the shared right-rail viewer on that subagent.
 */

import { useMemo } from "react";
import { createT, type Locale } from "@/i18n";
import { IconRobot } from "@/components/icons";
import { useSubagents } from "@/hooks/useSubagents";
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
import { EnvBlock } from "./EnvBlock";

export type EnvSubagentsBlockProps = {
  locale: Locale | string;
  sessionId?: string | null;
  /** Called before opening the viewer (e.g. close the dropdown panel). */
  onNavigate?: () => void;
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
  const statusLabel = tr(subagentStatusLabelKey(status));
  const label = subagentDisplayLabel(run);
  // Only the identity parts the CLI supplied; raw child session ids are internal.
  const identity = [
    run.subagentType,
    run.model ? subagentModelLabel(run.model) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <li>
      <button
        type="button"
        className="sw-env-agent"
        data-testid={`env-subagent-row-${run.subagentId}`}
        onClick={() => onOpen(run.subagentId)}
      >
        <span
          className={`sw-env-agent__dot sw-env-agent__dot--${status}`}
          role="img"
          aria-label={statusLabel}
          title={statusLabel}
        />
        <span className="sw-env-agent__text">
          <span className="sw-env-agent__line">
            <span className="sw-env-agent__label" title={label}>
              {label}
            </span>
          </span>
          {identity ? (
            <span className="sw-env-agent__identity" title={identity}>
              {identity}
            </span>
          ) : null}
          {hasCounters(run) ? (
            <span className="sw-env-agent__meta">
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

export function EnvSubagentsBlock({
  locale,
  sessionId = null,
  onNavigate,
}: EnvSubagentsBlockProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);
  const sid = (sessionId || "").trim();
  const runs = useSubagents(sid || null);
  const runningCount = runs.filter(
    (run) => subagentDisplayStatus(run) === "running",
  ).length;

  if (!sid || runs.length === 0) return null;

  const openViewer = (subagentId: string) => {
    onNavigate?.();
    requestSubagentViewer({ sessionId: sid, childId: subagentId });
  };

  return (
    <EnvBlock
      title={tr("tasks.subagentsTitle")}
      testId="env-block-subagents"
      className="sw-env-block--agents"
      icon={<IconRobot size={14} />}
      action={
        runningCount > 0 ? (
          <span
            className="sw-env-count"
            data-testid="env-subagents-running"
            title={tr("tasks.runningCount", { n: runningCount })}
            aria-label={tr("tasks.runningCount", { n: runningCount })}
          >
            {runningCount}
          </span>
        ) : null
      }
    >
      <ul className="sw-env-agentlist" aria-label={tr("tasks.subagentsTitle")}>
        {runs.map((run) => (
          <SubagentRow
            key={run.subagentId}
            run={run}
            tr={tr}
            locale={locale as Locale}
            onOpen={openViewer}
          />
        ))}
      </ul>
    </EnvBlock>
  );
}
