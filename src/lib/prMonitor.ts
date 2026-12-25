/**
 * PR monitor — the client half: what a watch row shows, and how the
 * environment panel shapes the host's pushed state.
 *
 * The host owns the watches, the poll, the reading of a change and the
 * follow-up turn (`src-tauri/src/pr_monitor/mod.rs`). It pushes the rows
 * (`pr-monitor://state`); wake outcomes stay host-only so the agent is informed
 * without bothering the user. Everything here is pure rendering logic that can
 * be tested on its own.
 */

import type { createT } from "@/i18n";
import type {
  GitPrCheckEntry,
  GitPrHubEntry,
  PrChecksSummary,
} from "./gitPrHub";

type TFn = ReturnType<typeof createT>;

/** Longest PR title kept in a menu row, in code points. */
export const PR_ROW_TITLE_MAX = 80;
/** While the environment panel is open, re-read the repo PR list this often. */
export const PR_LIST_POLL_MS = 20_000;
/** Cap on row-summary characters (a change line from the host). */
const SUMMARY_CAP = 200;

// ── Host payloads mirrored from src-tauri/src/pr_monitor.rs ─────────────────

/** The PR as a watch row shows it; the conversation stays on the host. */
export type PrMonitorSnapshot = {
  number: number;
  title: string;
  url: string;
  /** OPEN | MERGED | CLOSED ("" when unknown). */
  state: string;
  isDraft: boolean;
  mergeable: string;
  headRefName: string;
  baseRefName: string;
  updatedAt: string;
  checks: PrChecksSummary;
};

/** One PR a session watches. */
export type PrMonitorWatchInfo = {
  sessionId: string;
  projectPath: string;
  prNumber: number;
  intervalSecs: number;
  mountedAt: string;
  lastPollAt?: string | null;
  lastUpdateAt?: string | null;
  lastError?: string | null;
  polls: number;
  updates: number;
  /** The PR merged or closed; the host stops the watch after the last wake. */
  terminal: boolean;
  snapshot?: PrMonitorSnapshot | null;
  /** Localized summary of the last delivered change ("" until one lands). */
  lastChange?: string | null;
  /** A wake for this PR is waiting for its chat to go idle. */
  pending: boolean;
};

/** `pr-monitor://state` payload. */
export type PrMonitorStateEvent = {
  sessionId: string;
  watches: PrMonitorWatchInfo[];
  /** Host-wide counter, so an older push cannot overwrite a newer read. */
  revision?: number;
};

// ── Rows ────────────────────────────────────────────────────────────────────

/** One row of the repo-wide PR list in the environment panel. */
export type PrListRow = {
  number: number;
  title: string;
  state: string | null;
  isDraft: boolean;
  /** MERGEABLE | CONFLICTING | UNKNOWN */
  mergeable: string | null;
  url: string | null;
  /** Localized checks rollup ("" when unknown). */
  checksLine: string | null;
  checks: PrChecksSummary | null;
  /** The PR's own head branch — read-only metadata, not a binding. */
  branch: string | null;
  updatedAt: string | null;
  /** This chat watches it. */
  watching: boolean;
  /** A watch/unwatch call for this row is in flight. */
  busy: boolean;
};

function clampSingleLine(raw: string | null | undefined, max: number): string {
  const s = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const limit = Math.max(1, Math.trunc(max));
  const chars = Array.from(s);
  if (chars.length <= limit) return s;
  if (limit === 1) return "…";
  return chars.slice(0, limit - 1).join("").replace(/\s+$/, "") + "…";
}

/** Whitespace-collapsed title, ellipsized past `max` code points. */
export function truncatePrTitle(
  title: string | null | undefined,
  max: number = PR_ROW_TITLE_MAX,
): string {
  return clampSingleLine(title, max);
}

/** `#1316 Fix the thing…` — empty when the PR number is unusable. */
export function formatPrRowLabel(
  pr: { number?: number | null; title?: string | null } | null | undefined,
  max: number = PR_ROW_TITLE_MAX,
): string {
  const n = Math.trunc(Number(pr?.number));
  if (!Number.isFinite(n) || n <= 0) return "";
  const title = truncatePrTitle(pr?.title, max);
  return title ? `#${n} ${title}` : `#${n}`;
}

/**
 * Localized checks rollup for a row (`3 pass · 1 fail`).
 * Empty when there is nothing to report — never invents a zero.
 */
export function formatChecksLine(
  summary: PrChecksSummary | null | undefined,
  tr: TFn,
): string {
  const n = (raw: unknown) => {
    const v = Number(raw);
    return Number.isFinite(v) ? v : 0;
  };
  if (!summary || n(summary.total) <= 0) return "";
  const parts: string[] = [];
  if (n(summary.pass) > 0) {
    parts.push(tr("prMonitor.checks.pass", { count: n(summary.pass) }));
  }
  if (n(summary.fail) > 0) {
    parts.push(tr("prMonitor.checks.fail", { count: n(summary.fail) }));
  }
  if (n(summary.pending) > 0) {
    parts.push(tr("prMonitor.checks.pending", { count: n(summary.pending) }));
  }
  if (n(summary.cancel) > 0) {
    parts.push(tr("side.env.prChecks.cancel", { count: n(summary.cancel) }));
  }
  if (n(summary.skipping) > 0) {
    parts.push(tr("side.env.prChecks.skip", { count: n(summary.skipping) }));
  }
  return parts.join(" · ");
}

/** CI badge tone for a PR row or its expanded detail. */
export function checksTone(
  summary: PrChecksSummary | null | undefined,
): "pass" | "fail" | "pending" | "none" {
  if (!summary || summary.total <= 0) return "none";
  if (summary.fail > 0) return "fail";
  if (summary.pending > 0 || summary.cancel > 0 || summary.skipping > 0) {
    return summary.pass > 0 && summary.pending === 0 && summary.cancel === 0
      ? "pass"
      : "pending";
  }
  return summary.pass > 0 ? "pass" : "pending";
}

const CHECK_BUCKET_ORDER: Record<string, number> = {
  fail: 0,
  pending: 1,
  cancel: 2,
  unknown: 3,
  skipping: 4,
  pass: 5,
};

/** Checks worth surfacing first: failing / pending / cancelled rows first. */
export function prioritizeCheckRows(
  checks: readonly GitPrCheckEntry[] | null | undefined,
  max = 4,
): { rows: GitPrCheckEntry[]; more: number } {
  const list = Array.isArray(checks) ? checks.filter(Boolean) : [];
  const sorted = list
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const ab = CHECK_BUCKET_ORDER[a.row.bucket] ?? 3;
      const bb = CHECK_BUCKET_ORDER[b.row.bucket] ?? 3;
      if (ab !== bb) return ab - bb;
      return a.index - b.index;
    })
    .map((entry) => entry.row);
  const limit = Math.max(0, Math.trunc(max));
  return {
    rows: sorted.slice(0, limit),
    more: Math.max(0, sorted.length - limit),
  };
}

/** Normalize provider state names into the shared OPEN/MERGED/CLOSED set. */
export function normalizePrState(raw: string | null | undefined): string {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "open" || s === "opened") return "OPEN";
  if (s === "merged") return "MERGED";
  if (s === "closed" || s === "locked") return "CLOSED";
  return s ? s.toUpperCase() : "OPEN";
}

export type PrListUnavailableKind =
  | "need_gh"
  | "need_git"
  | "not_repo"
  | "unavailable";

/** Map the host's plain-English soft-fail reason into a localized bucket. */
export function classifyPrListUnavailable(
  reason: string | null | undefined,
): PrListUnavailableKind {
  const r = (reason ?? "").trim().toLowerCase();
  if (!r) return "unavailable";
  if (
    r.includes("gh not available") ||
    r.includes("gh not found") ||
    r.includes("cli not found") ||
    r.includes("command not found")
  ) {
    return "need_gh";
  }
  if (r.includes("git not available")) return "need_git";
  if (r.includes("not a git") || r.includes("not a repository")) {
    return "not_repo";
  }
  return "unavailable";
}

/**
 * The repo's open PRs, most recently updated first.
 *
 * The list is the repository's, not a branch's: every PR of the repo is offered
 * to the chat, and which branch its head sits on is just how the PR is built.
 */
export function sortPrsForList(
  prs: readonly GitPrHubEntry[] | null | undefined,
): GitPrHubEntry[] {
  return (Array.isArray(prs) ? prs : [])
    .filter((pr) => pr && Number.isFinite(Number(pr.number)))
    .slice()
    .sort((a, b) => {
      const at = Date.parse(String(a.updatedAt ?? "")) || 0;
      const bt = Date.parse(String(b.updatedAt ?? "")) || 0;
      if (at !== bt) return bt - at;
      return Number(b.number) - Number(a.number);
    });
}

/**
 * The rows the environment panel renders: the repo's PRs plus any watched PR
 * the repo list does not currently carry (for example when `gh pr list` was
 * unavailable but this chat already holds a host watch with a snapshot).
 */
export function prListRows(
  prs: readonly GitPrHubEntry[] | null | undefined,
  watches: readonly PrMonitorWatchInfo[] | null | undefined,
  opts: { busy?: readonly number[]; tr: TFn },
): PrListRow[] {
  const busy = new Set((opts.busy ?? []).map((n) => Number(n)));
  const byNumber = new Map<number, PrMonitorWatchInfo>();
  for (const watch of Array.isArray(watches) ? watches : []) {
    const n = Number(watch?.prNumber);
    if (watch && Number.isFinite(n) && n > 0) byNumber.set(n, watch);
  }
  const rows: PrListRow[] = sortPrsForList(prs).map((pr) => {
    const number = Number(pr.number);
    const watch = byNumber.get(number);
    const checks = pr.checks ?? null;
    return {
      number,
      title: String(pr.title ?? ""),
      state: String(pr.state ?? "").trim() || null,
      isDraft: !!pr.isDraft,
      mergeable: String(pr.mergeable ?? "").trim() || null,
      url: String(pr.url ?? "").trim() || null,
      checksLine: formatChecksLine(checks, opts.tr) || null,
      checks,
      branch: String(pr.headRefName ?? "").trim() || null,
      updatedAt: String(pr.updatedAt ?? "").trim() || null,
      watching: !!watch,
      busy: busy.has(number),
    };
  });
  const seen = new Set(rows.map((row) => row.number));
  for (const [number, watch] of byNumber) {
    if (seen.has(number)) continue;
    const snap = watch.snapshot ?? null;
    const checks = snap?.checks ?? null;
    rows.push({
      number,
      title: String(snap?.title ?? ""),
      state: snap?.state ? String(snap.state).trim() || null : null,
      isDraft: !!snap?.isDraft,
      mergeable: snap?.mergeable ? String(snap.mergeable).trim() || null : null,
      url: snap?.url ? String(snap.url).trim() || null : null,
      checksLine: formatChecksLine(checks, opts.tr) || null,
      checks,
      branch: snap?.headRefName ? String(snap.headRefName).trim() || null : null,
      updatedAt: snap?.updatedAt ? String(snap.updatedAt).trim() || null : null,
      watching: true,
      busy: busy.has(number),
    });
  }
  return rows;
}

/** Wakes waiting for this chat to go idle. */
export function pendingWakeCount(
  watches: readonly PrMonitorWatchInfo[] | null | undefined,
): number {
  return (Array.isArray(watches) ? watches : []).filter((w) => w?.pending).length;
}

/** The most recent change a watch delivered, or `null`. */
export function lastChangeOf(
  watches: readonly PrMonitorWatchInfo[] | null | undefined,
): string | null {
  const rows = (Array.isArray(watches) ? watches : [])
    .filter((w) => !!w && !!String(w.lastChange ?? "").trim())
    .slice()
    .sort((a, b) => {
      const at = Date.parse(String(a.lastUpdateAt ?? "")) || 0;
      const bt = Date.parse(String(b.lastUpdateAt ?? "")) || 0;
      return bt - at;
    });
  const text = String(rows[0]?.lastChange ?? "").trim();
  return text ? clampSingleLine(text, SUMMARY_CAP) : null;
}

/** The first poll failure the host reported for this chat's watches, or `null`. */
export function watchErrorOf(
  watches: readonly PrMonitorWatchInfo[] | null | undefined,
): string | null {
  const hit = (Array.isArray(watches) ? watches : []).find(
    (w) => !!w && !!String(w.lastError ?? "").trim(),
  );
  const text = String(hit?.lastError ?? "").trim();
  return text ? clampSingleLine(text, SUMMARY_CAP) : null;
}
