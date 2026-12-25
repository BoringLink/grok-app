/**
 * Repository pull-request rows inside the environment panel's Pull request
 * block. One compact row per open PR; clicking a row unfolds/folds its state,
 * expanded CI detail and browser link without leaving the panel. Watching
 * wakes the chat host-side when comments or CI change; no app notification is
 * sent.
 */

import { useEffect, useMemo, useState } from "react";
import { createT, type Locale } from "@/i18n";
import {
  IconAlertTriangle,
  IconBell,
  IconBellOff,
  IconChevronDown,
  IconChevronRight,
  IconExternalLink,
} from "@/components/icons";
import { Tip } from "@/components/ui/tooltip";
import * as api from "@/lib/api";
import { formatRelativeTime } from "@/lib/accountUi";
import type { GitPrCheckEntry, PrChecksSummary } from "@/lib/gitPrHub";
import {
  checksTone,
  formatPrRowLabel,
  normalizePrState,
  prioritizeCheckRows,
  type PrListRow,
} from "@/lib/prMonitor";

export type EnvPrListProps = {
  locale: Locale | string;
  projectPath: string;
  rows: readonly PrListRow[];
  canWatch: boolean;
  /** Bumped by the block refresh button to re-read expanded CI detail. */
  refreshToken?: number;
  onOpenExternal?: (url: string) => void;
  onToggleWatch: (prNumber: number) => void;
};

type ChecksState =
  | { status: "idle" }
  | { status: "loading" }
  | {
      status: "ready";
      rows: GitPrCheckEntry[];
      summary: PrChecksSummary | null;
    }
  | { status: "error" };

function CheckRow({
  row,
  onOpenExternal,
  tr,
}: {
  row: GitPrCheckEntry;
  onOpenExternal?: (url: string) => void;
  tr: ReturnType<typeof createT>;
}) {
  const bucket = ["pass", "fail", "pending", "skipping", "cancel"].includes(
    row.bucket,
  )
    ? row.bucket
    : "pending";
  const content = (
    <>
      <span className={`sw-env-dot sw-env-dot--${bucket}`} aria-hidden />
      <span className="sw-env-check__name" title={row.name}>
        {row.name}
      </span>
      <span className="sw-env-check__state">{row.state || row.bucket}</span>
    </>
  );
  if (row.link && onOpenExternal) {
    return (
      <button
        type="button"
        className="sw-env-check sw-env-check--link"
        title={`${row.name} · ${tr("prHub.openCheck")}`}
        onClick={() => onOpenExternal(row.link!)}
      >
        {content}
      </button>
    );
  }
  return (
    <div className="sw-env-check" title={row.name}>
      {content}
    </div>
  );
}

function stateTone(
  row: PrListRow,
  state: string,
  checks: ReturnType<typeof checksTone>,
): "pass" | "fail" | "pending" | "none" {
  if (state === "MERGED") return "pass";
  if (state === "CLOSED") return "none";
  if (state === "OPEN" && row.isDraft) return "pending";
  if (checks === "fail") return "fail";
  if (checks === "pending") return "pending";
  if (checks === "pass") return "pass";
  return state === "OPEN" ? "pending" : "none";
}

function PrRow({
  locale,
  projectPath,
  row,
  canWatch,
  refreshToken,
  onOpenExternal,
  onToggleWatch,
}: {
  locale: Locale | string;
  projectPath: string;
  row: PrListRow;
  canWatch: boolean;
  refreshToken: number;
  onOpenExternal?: (url: string) => void;
  onToggleWatch: (prNumber: number) => void;
}) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);
  const [open, setOpen] = useState(false);
  const [checks, setChecks] = useState<ChecksState>({ status: "idle" });

  useEffect(() => {
    if (!open) return;
    if (!projectPath || !api.isDesktopHost()) {
      setChecks({ status: "ready", rows: [], summary: row.checks });
      return;
    }
    let cancelled = false;
    setChecks((prev) =>
      prev.status === "ready" && prev.rows.length > 0
        ? prev
        : { status: "loading" },
    );
    void api
      .gitPrChecks(projectPath, row.number)
      .then((res) => {
        if (cancelled) return;
        if (!res || !res.available) {
          setChecks({ status: "error" });
          return;
        }
        setChecks({
          status: "ready",
          rows: Array.isArray(res.checks) ? res.checks.filter(Boolean) : [],
          summary: res.summary ?? row.checks,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setChecks({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    projectPath,
    row.number,
    row.updatedAt,
    row.checksLine,
    refreshToken,
  ]);

  const rawState = (row.state || "").trim();
  // A watched PR snapshot may carry no state (seed/list read failed). Do not
  // present that unknown state as factually open.
  const state = rawState ? normalizePrState(rawState) : "";
  const rollup = checksTone(row.checks);
  const tone = stateTone(row, state, rollup);
  const stateLabel = !state
    ? null
    : row.isDraft && state === "OPEN"
      ? tr("prHub.draft")
      : state === "MERGED"
        ? tr("side.env.prStateMerged")
        : state === "CLOSED"
          ? tr("side.env.prStateClosed")
          : state === "OPEN"
            ? tr("side.env.prStateOpen")
            : rawState;
  const conflict =
    state === "OPEN" && String(row.mergeable ?? "").toUpperCase() === "CONFLICTING";
  const label = formatPrRowLabel(row);
  const meta = [
    row.state ? row.state.toUpperCase() : "",
    row.checksLine ?? "",
    row.branch ?? "",
  ]
    .filter(Boolean)
    .join(" · ");
  const updated = row.updatedAt
    ? formatRelativeTime(row.updatedAt, String(locale))
    : "";
  const checkRows =
    checks.status === "ready"
      ? prioritizeCheckRows(checks.rows, checks.rows.length).rows
      : [];
  const checkCount =
    checks.status === "ready"
      ? checkRows.length || Number(checks.summary?.total ?? 0)
      : 0;

  return (
    <li
      className={"sw-env-prrow" + (open ? " is-open" : "")}
      data-testid="env-pr-row"
      data-pr-number={row.number}
    >
      <div className="sw-env-prrow__head">
        <button
          type="button"
          className="sw-env-prrow__main"
          aria-expanded={open}
          title={[row.title, row.branch].filter(Boolean).join("\n")}
          data-testid={`env-pr-toggle-${row.number}`}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="sw-env-prrow__chev" aria-hidden>
            {open ? (
              <IconChevronDown size={13} />
            ) : (
              <IconChevronRight size={13} />
            )}
          </span>
          <span className="sw-env-prrow__text">
            <span className="sw-env-prrow__label">{label}</span>
            {meta ? <span className="sw-env-prrow__meta">{meta}</span> : null}
          </span>
        </button>
        <Tip
          label={
            row.watching ? tr("prMonitor.unwatchTip") : tr("prMonitor.watchTip")
          }
          className="ui-tip--wrap"
        >
          <button
            type="button"
            className={"sw-env-iconbtn" + (row.watching ? " is-on" : "")}
            aria-pressed={row.watching}
            aria-label={
              row.watching ? tr("prMonitor.unwatch") : tr("prMonitor.watch")
            }
            data-testid={`env-pr-watch-${row.number}`}
            disabled={!canWatch || row.busy}
            onClick={() => onToggleWatch(row.number)}
          >
            {row.watching ? (
              <IconBellOff size={14} aria-hidden />
            ) : (
              <IconBell size={14} aria-hidden />
            )}
          </button>
        </Tip>
      </div>
      {open ? (
        <div
          className="sw-env-prdetail"
          data-testid={`env-pr-detail-${row.number}`}
        >
          <div className="sw-env-prdetail__meta">
            {stateLabel ? (
              <span
                className={`sw-env-badge sw-env-badge--${tone}`}
                data-testid={`env-pr-state-${row.number}`}
              >
                {stateLabel}
              </span>
            ) : null}
            {conflict ? (
              <span className="sw-env-badge sw-env-badge--fail">
                <IconAlertTriangle size={11} aria-hidden />
                {tr("prHub.conflicting")}
              </span>
            ) : null}
            {row.checks && row.checks.total > 0 ? (
              <span className={`sw-env-badge sw-env-badge--${rollup}`}>
                <span
                  className={`sw-env-dot sw-env-dot--${rollup}`}
                  aria-hidden
                />
                {row.checksLine}
              </span>
            ) : null}
            {row.watching ? (
              <span
                className="sw-env-badge sw-env-badge--watch"
                data-testid={`env-pr-watching-${row.number}`}
              >
                {tr("prMonitor.watching")}
              </span>
            ) : null}
            {updated ? (
              <span className="sw-env-prdetail__updated">
                {tr("side.env.prUpdated", { time: updated })}
              </span>
            ) : null}
          </div>
          {row.url && onOpenExternal ? (
            <button
              type="button"
              className="sw-env-linkbtn sw-env-prdetail__open"
              data-testid={`env-pr-open-${row.number}`}
              onClick={() => onOpenExternal(row.url!)}
            >
              <IconExternalLink size={12} aria-hidden />
              <span>{tr("prHub.openInBrowser")}</span>
            </button>
          ) : null}
          <div className="sw-env-prdetail__checks">
            <div className="sw-env-ci__head sw-env-ci__head--static">
              <span>{tr("side.env.checksTitle")}</span>
              {checkCount > 0 ? (
                <span className="sw-env-ci__count">{checkCount}</span>
              ) : null}
            </div>
            {checks.status === "loading" ? (
              <p
                className="sw-env-hint sw-env-hint--subtle"
                data-testid={`env-pr-checks-loading-${row.number}`}
              >
                {tr("prHub.checks.loading")}
              </p>
            ) : checks.status === "error" ? (
              <p
                className="sw-env-hint sw-env-hint--warn"
                data-testid={`env-pr-checks-error-${row.number}`}
              >
                {tr("prHub.checks.failed")}
              </p>
            ) : checks.status === "ready" && checkRows.length > 0 ? (
              <div
                className="sw-env-checks"
                data-testid={`env-pr-checks-${row.number}`}
              >
                {checkRows.map((check, index) => (
                  <CheckRow
                    key={`${index}:${check.name}:${check.workflow ?? ""}:${check.state}`}
                    row={check}
                    onOpenExternal={onOpenExternal}
                    tr={tr}
                  />
                ))}
              </div>
            ) : checks.status === "ready" ? (
              <p
                className="sw-env-hint sw-env-hint--subtle"
                data-testid={`env-pr-checks-empty-${row.number}`}
              >
                {tr("prHub.checks.none")}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

export function EnvPrList({
  locale,
  projectPath,
  rows,
  canWatch,
  refreshToken = 0,
  onOpenExternal,
  onToggleWatch,
}: EnvPrListProps) {
  if (rows.length === 0) return null;
  return (
    <ul className="sw-env-prlist__rows" data-testid="env-pr-list">
      {rows.map((row) => (
        <PrRow
          key={row.number}
          locale={locale}
          projectPath={projectPath}
          row={row}
          canWatch={canWatch}
          refreshToken={refreshToken}
          onOpenExternal={onOpenExternal}
          onToggleWatch={onToggleWatch}
        />
      ))}
    </ul>
  );
}
