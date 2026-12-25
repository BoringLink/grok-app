/**
 * Pull request block: the repository's open PRs with live CI state, expandable
 * rows and this chat's watch bells. The block is the single UI authority for PR
 * monitoring; clicking a row unfolds/folds it in place, never navigating away.
 * The host polls watched PRs and wakes the agent without user notifications.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createT, type Locale } from "@/i18n";
import { IconBrandGithub, IconRefresh } from "@/components/icons";
import * as api from "@/lib/api";
import {
  classifyPrListUnavailable,
  prListRows,
} from "@/lib/prMonitor";
import { usePrMonitor } from "@/hooks/usePrMonitor";
import { EnvBlock } from "./EnvBlock";
import { EnvPrList } from "./EnvPrList";

export type EnvChangeRequestBlockProps = {
  locale: Locale | string;
  active: boolean;
  sessionId?: string | null;
  projectPath: string | null;
  isGitProject: boolean;
  /** SSH project alias: git_pr_list / gh run on the local machine only. */
  sshAlias?: string | null;
  onOpenExternal?: (url: string) => void;
};

export function EnvChangeRequestBlock({
  locale,
  active,
  sessionId = null,
  projectPath,
  isGitProject,
  sshAlias = null,
  onOpenExternal,
}: EnvChangeRequestBlockProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);
  const cleanSshAlias = (sshAlias || "").trim();
  const monitorEnabled =
    active &&
    !cleanSshAlias &&
    isGitProject &&
    !!projectPath &&
    api.isDesktopHost();
  const monitor = usePrMonitor({
    enabled: monitorEnabled,
    projectPath,
    sessionId,
    locale: locale as Locale,
  });
  const {
    refresh,
    refreshWatches,
    toggleWatch,
    ready,
    available,
    reason,
    prs,
    watches,
    busy,
    canWatch,
    watching,
    pendingCount,
    lastChange,
    watchError,
    actionError,
    loading,
  } = monitor;
  const [refreshToken, setRefreshToken] = useState(0);

  const rows = useMemo(
    () => prListRows(prs, watches, { busy, tr }),
    [prs, watches, busy, tr],
  );

  // PR list polls land with a fresh array reference; forward that tick so
  // expanded CI checks stay in sync with the 30 s polling cadence as well.
  const polledPrsRef = useRef(prs);
  useEffect(() => {
    if (polledPrsRef.current === prs) return;
    polledPrsRef.current = prs;
    setRefreshToken((n) => n + 1);
  }, [prs]);

  const refreshAll = useCallback(() => {
    refresh();
    refreshWatches();
  }, [refresh, refreshWatches]);

  let body: ReactNode;
  if (cleanSshAlias) {
    body = (
      <p className="sw-env-hint" data-testid="env-pr-remote">
        {tr("side.env.computerRemotePr", { alias: cleanSshAlias })}
      </p>
    );
  } else if (!projectPath || !isGitProject) {
    body = (
      <p className="sw-env-hint" data-testid="env-pr-not-git">
        {tr("prHub.notGit")}
      </p>
    );
  } else if (!ready) {
    body = (
      <p className="sw-env-hint" data-testid="env-pr-loading">
        {tr("side.env.prChecking")}
      </p>
    );
  } else {
    const unavailable = available === false;
    const kind = classifyPrListUnavailable(reason);
    const reasonText =
      kind === "need_gh"
        ? tr("prHub.needGh")
        : kind === "need_git"
          ? tr("prHub.needGit")
          : kind === "not_repo"
            ? tr("prHub.notGit")
            : tr("prHub.unavailable");
    const rawReason =
      kind === "unavailable" && reason && reason.trim()
        ? reason.trim()
        : null;
    body = (
      <>
        {unavailable ? (
          <div className="sw-env-emptybox" data-testid="env-pr-unavailable">
            <p className="sw-env-hint sw-env-hint--warn">{reasonText}</p>
            {rawReason ? (
              <p className="sw-env-hint sw-env-hint--subtle" title={rawReason}>
                {rawReason}
              </p>
            ) : null}
          </div>
        ) : null}
        {rows.length > 0 ? (
          <EnvPrList
            locale={locale}
            projectPath={projectPath}
            rows={rows}
            canWatch={canWatch}
            refreshToken={refreshToken}
            onOpenExternal={onOpenExternal}
            onToggleWatch={toggleWatch}
          />
        ) : !unavailable ? (
          <p
            className="sw-env-hint sw-env-hint--subtle"
            data-testid="env-pr-empty"
          >
            {tr("prMonitor.empty")}
          </p>
        ) : null}
      </>
    );
  }

  const watchNotice = actionError ? (
    <p className="sw-env-error" role="alert" data-testid="env-watch-error">
      {actionError}
    </p>
  ) : watchError ? (
    <p className="sw-env-hint sw-env-hint--warn" data-testid="env-watch-poll-error">
      {tr("side.env.watchPollError", { reason: watchError })}
    </p>
  ) : null;

  const watchMeta = [
    pendingCount > 0 ? (
      <p className="sw-env-hint" key="pending" data-testid="env-watch-pending">
        {tr("prMonitor.pendingWakes", { count: String(pendingCount) })}
      </p>
    ) : null,
    lastChange ? (
      <p className="sw-env-hint" key="last" data-testid="env-watch-last-change">
        {tr("prMonitor.lastUpdate", { summary: lastChange })}
      </p>
    ) : null,
  ].filter(Boolean);

  return (
    <EnvBlock
      title={tr("prMonitor.menuHead")}
      testId="env-block-change-request"
      className="sw-env-block--cr"
      icon={<IconBrandGithub size={14} />}
      action={
        cleanSshAlias ? (
          <span className="sw-env-provider">SSH</span>
        ) : (
          <>
            {watching > 0 ? (
              <span
                className="sw-env-provider"
                title={tr("prMonitor.chipCountTip", {
                  count: String(watching),
                })}
                data-testid="env-watching-count"
              >
                {tr("prMonitor.chipCount", { count: String(watching) })}
              </span>
            ) : null}
            <span className="sw-env-provider">GitHub</span>
            {projectPath && isGitProject ? (
              <button
                type="button"
                className={"sw-env-iconbtn" + (loading ? " is-busy" : "")}
                aria-label={tr("prHub.refresh")}
                title={tr("prHub.refresh")}
                data-testid="env-pr-refresh"
                onClick={refreshAll}
              >
                <IconRefresh size={14} aria-hidden />
              </button>
            ) : null}
          </>
        )
      }
    >
      {body}
      {cleanSshAlias ? null : watchNotice}
      {cleanSshAlias ? null : watchMeta}
    </EnvBlock>
  );
}
