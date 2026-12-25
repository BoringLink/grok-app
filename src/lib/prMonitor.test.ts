/**
 * PR monitor pure-logic tests: row labels, the repo list and chat-level hints.
 *
 * These drive the shipped functions with payloads shaped like the host's
 * (`src-tauri/src/pr_monitor/mod.rs`), so the rows are exercised the way the
 * environment panel renders them.
 */

import { describe, expect, it } from "vitest";
import { createT } from "@/i18n";
import type { GitPrHubEntry, PrChecksSummary } from "@/lib/gitPrHub";
import {
  PR_ROW_TITLE_MAX,
  PR_LIST_POLL_MS,
  checksTone,
  classifyPrListUnavailable,
  formatChecksLine,
  formatPrRowLabel,
  lastChangeOf,
  normalizePrState,
  pendingWakeCount,
  prioritizeCheckRows,
  prListRows,
  sortPrsForList,
  truncatePrTitle,
  watchErrorOf,
  type PrMonitorWatchInfo,
} from "@/lib/prMonitor";

const tr = createT("en");

function summary(partial: Partial<PrChecksSummary> = {}): PrChecksSummary {
  return {
    pass: 0,
    fail: 0,
    pending: 0,
    skipping: 0,
    cancel: 0,
    total: 0,
    overall: "none",
    ...partial,
  };
}

function prEntry(over: Partial<GitPrHubEntry> = {}): GitPrHubEntry {
  return {
    number: 1316,
    title: "feat(tasks): follow live subagent runs in the Tasks panel",
    url: "https://github.com/RongleCat/grok-app/pull/1316",
    author: "BoringLink",
    state: "OPEN",
    isDraft: false,
    headRefName: "feat/subagent-live-monitor",
    baseRefName: "main",
    updatedAt: "2026-10-11T09:00:00Z",
    checks: summary({ pass: 4, total: 4, overall: "pass" }),
    ...over,
  };
}

function watch(over: Partial<PrMonitorWatchInfo> = {}): PrMonitorWatchInfo {
  return {
    sessionId: "s1",
    projectPath: "/repo",
    prNumber: 1316,
    intervalSecs: 60,
    mountedAt: "2026-10-11T10:00:00Z",
    polls: 3,
    updates: 1,
    terminal: false,
    pending: false,
    ...over,
  };
}

// ── Labels ──────────────────────────────────────────────────────────────────

describe("truncatePrTitle / formatPrRowLabel", () => {
  it("keeps a short title and ellipsizes a long one", () => {
    expect(truncatePrTitle("Fix CI", 20)).toBe("Fix CI");
    const long = truncatePrTitle("a".repeat(40), 10);
    expect(Array.from(long)).toHaveLength(10);
    expect(long.endsWith("…")).toBe(true);
  });

  it("collapses whitespace so a row stays one line", () => {
    expect(truncatePrTitle("Fix\n  the   thing", 40)).toBe("Fix the thing");
  });

  it("counts code points, never splitting a surrogate pair", () => {
    const emoji = "🚀".repeat(5);
    expect(Array.from(truncatePrTitle(emoji, 3))).toHaveLength(3);
    expect(truncatePrTitle("🚀 tail", 40)).toBe("🚀 tail");
  });

  it("labels a row with its number, and never invents one", () => {
    expect(formatPrRowLabel({ number: 1316, title: "Fix CI" })).toBe("#1316 Fix CI");
    expect(formatPrRowLabel({ number: 1316, title: "" })).toBe("#1316");
    expect(formatPrRowLabel({ number: 0, title: "Fix CI" })).toBe("");
    expect(formatPrRowLabel(null)).toBe("");
  });

  it("uses the menu width for a row and the default elsewhere", () => {
    expect(PR_ROW_TITLE_MAX).toBe(80);
    const title = "x".repeat(200);
    // `#1316 ` rides in front of the clamped title.
    expect(Array.from(formatPrRowLabel({ number: 1, title }))).toHaveLength(83);
    expect(Array.from(formatPrRowLabel({ number: 1, title }, 10))).toHaveLength(13);
    expect(formatPrRowLabel({ number: 1, title }, 10).endsWith("…")).toBe(true);
  });
});

describe("formatChecksLine", () => {
  it("summarizes what the rollup knows and nothing more", () => {
    expect(formatChecksLine(summary({ pass: 4, fail: 1, pending: 2, total: 7 }), tr)).toBe(
      "4 pass · 1 fail · 2 pending",
    );
    expect(formatChecksLine(summary({ fail: 1, total: 1 }), tr)).toBe("1 fail");
    // No checks → no line, never an invented zero.
    expect(formatChecksLine(summary(), tr)).toBe("");
    expect(formatChecksLine(null, tr)).toBe("");
  });

  it("includes cancelled and skipped runs", () => {
    expect(
      formatChecksLine(
        summary({ pass: 1, cancel: 2, skipping: 3, total: 6 }),
        tr,
      ),
    ).toBe("1 pass · 2 cancelled · 3 skipped");
  });
});

describe("PR status and CI helpers", () => {
  it("derives CI tone from the checks summary", () => {
    expect(checksTone(null)).toBe("none");
    expect(checksTone(summary({ pass: 2, total: 2 }))).toBe("pass");
    expect(checksTone(summary({ pass: 1, pending: 1, total: 2 }))).toBe(
      "pending",
    );
    expect(checksTone(summary({ fail: 1, pending: 1, total: 2 }))).toBe(
      "fail",
    );
    expect(checksTone(summary({ cancel: 3, total: 3 }))).toBe("pending");
    expect(checksTone(summary({ skipping: 2, total: 2 }))).toBe("pending");
    expect(checksTone(summary({ pass: 1, cancel: 1, total: 2 }))).toBe(
      "pending",
    );
  });

  it("puts failing and pending checks first and counts the rest", () => {
    const checks = [
      { name: "a", state: "SUCCESS", bucket: "pass" },
      { name: "b", state: "FAILURE", bucket: "fail" },
      { name: "c", state: "IN_PROGRESS", bucket: "pending" },
      { name: "d", state: "SKIPPED", bucket: "skipping" },
      { name: "e", state: "FAILURE", bucket: "fail" },
    ];
    const { rows, more } = prioritizeCheckRows(checks, 3);
    expect(rows.map((r) => r.name)).toEqual(["b", "e", "c"]);
    expect(more).toBe(2);
  });

  it("normalizes provider states", () => {
    expect(normalizePrState("open")).toBe("OPEN");
    expect(normalizePrState("opened")).toBe("OPEN");
    expect(normalizePrState("merged")).toBe("MERGED");
    expect(normalizePrState("closed")).toBe("CLOSED");
    expect(normalizePrState("locked")).toBe("CLOSED");
    expect(normalizePrState(null)).toBe("OPEN");
  });

  it("classifies host soft-fail reasons", () => {
    expect(classifyPrListUnavailable("gh not available")).toBe("need_gh");
    expect(classifyPrListUnavailable("gh not found")).toBe("need_gh");
    expect(classifyPrListUnavailable("git not available")).toBe("need_git");
    expect(classifyPrListUnavailable("not a git repository")).toBe("not_repo");
    expect(classifyPrListUnavailable("gh timed out")).toBe("unavailable");
    expect(classifyPrListUnavailable("")).toBe("unavailable");
  });

  it("keeps the live PR list poll interval bounded", () => {
    expect(PR_LIST_POLL_MS).toBeGreaterThanOrEqual(10_000);
  });
});

// ── The repo list ───────────────────────────────────────────────────────────

describe("sortPrsForList", () => {
  it("orders the repository's PRs by the newest update", () => {
    const older = prEntry({ number: 2, updatedAt: "2026-10-10T09:00:00Z" });
    const newest = prEntry({ number: 7, updatedAt: "2026-10-12T09:00:00Z" });
    const middle = prEntry({ number: 5, updatedAt: "2026-10-11T09:00:00Z" });
    expect(sortPrsForList([older, newest, middle]).map((p) => p.number)).toEqual([
      7, 5, 2,
    ]);
  });

  it("falls back to the PR number when a date is missing", () => {
    const noDate = prEntry({ number: 2, updatedAt: null });
    const alsoNoDate = prEntry({ number: 9, updatedAt: null });
    expect(sortPrsForList([noDate, alsoNoDate]).map((p) => p.number)).toEqual([9, 2]);
  });

  it("survives an empty or absent list", () => {
    expect(sortPrsForList(null)).toEqual([]);
    expect(sortPrsForList([undefined as unknown as GitPrHubEntry])).toEqual([]);
  });
});

describe("prListRows", () => {
  it("lists every open PR of the repository, not just a branch's", () => {
    const rows = prListRows(
      [
        prEntry(),
        prEntry({
          number: 2,
          title: "Second fixture PR",
          headRefName: "test/pr-monitor-wake-2",
          checks: summary({ pass: 2, total: 2, overall: "pass" }),
        }),
      ],
      [],
      { tr },
    );
    expect(rows.map((r) => r.number)).toEqual([1316, 2]);
    // The head branch is metadata the PR carries, not a filter.
    expect(rows.map((r) => r.branch)).toEqual([
      "feat/subagent-live-monitor",
      "test/pr-monitor-wake-2",
    ]);
    expect(rows[0].checksLine).toBe("4 pass");
    expect(rows[0]).toMatchObject({
      isDraft: false,
      mergeable: null,
      url: "https://github.com/RongleCat/grok-app/pull/1316",
      updatedAt: "2026-10-11T09:00:00Z",
      checks: { pass: 4, total: 4, overall: "pass" },
    });
    expect(rows[0].watching).toBe(false);
    expect(rows[0].busy).toBe(false);
  });

  it("marks the PRs this chat watches and the toggles in flight", () => {
    const rows = prListRows([prEntry(), prEntry({ number: 2 })], [watch()], {
      busy: [2],
      tr,
    });
    const watched = rows.find((r) => r.number === 1316)!;
    const other = rows.find((r) => r.number === 2)!;
    expect(watched.watching).toBe(true);
    expect(watched.busy).toBe(false);
    expect(other.watching).toBe(false);
    expect(other.busy).toBe(true);
  });

  it("keeps the row when the host has not polled the PR yet", () => {
    const rows = prListRows([prEntry()], [watch({ snapshot: null })], { tr });
    expect(rows[0].watching).toBe(true);
    expect(rows[0].title).not.toBe("");
  });

  it("keeps a watched PR visible when the repo list is unavailable", () => {
    const rows = prListRows(
      [],
      [
        watch({
          prNumber: 77,
          snapshot: {
            number: 77,
            title: "Watched while gh list failed",
            url: "https://github.com/o/r/pull/77",
            state: "OPEN",
            isDraft: false,
            mergeable: "UNKNOWN",
            headRefName: "feat/77",
            baseRefName: "main",
            updatedAt: "2026-10-11T10:00:00Z",
            checks: summary({ pass: 1, fail: 1, total: 2, overall: "fail" }),
          },
        }),
      ],
      { busy: [77], tr },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      number: 77,
      title: "Watched while gh list failed",
      state: "OPEN",
      checksLine: "1 pass · 1 fail",
      branch: "feat/77",
      watching: true,
      busy: true,
    });
  });
});

// ── Chat-level hints ────────────────────────────────────────────────────────

describe("watch hints", () => {
  it("counts the wakes waiting for this chat", () => {
    expect(pendingWakeCount([watch(), watch({ prNumber: 2, pending: true })])).toBe(1);
    expect(pendingWakeCount([])).toBe(0);
    expect(pendingWakeCount(null)).toBe(0);
  });

  it("reports the most recent delivered change", () => {
    expect(
      lastChangeOf([
        watch({ lastChange: "CI is green (4/4 passed)", lastUpdateAt: "2026-10-11T09:00:00Z" }),
        watch({
          prNumber: 2,
          lastChange: "New comment from RongleCat: Please rebase.",
          lastUpdateAt: "2026-10-11T10:00:00Z",
        }),
      ]),
    ).toBe("New comment from RongleCat: Please rebase.");
    expect(lastChangeOf([watch()])).toBeNull();
    expect(lastChangeOf(null)).toBeNull();
  });

  it("reports a poll failure instead of looking healthy", () => {
    expect(
      watchErrorOf([watch(), watch({ prNumber: 2, lastError: "gh: not logged in" })]),
    ).toBe("gh: not logged in");
    expect(watchErrorOf([watch()])).toBeNull();
  });
});
