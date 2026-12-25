/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  isDesktopHost: vi.fn(() => true),
  gitPrList: vi.fn(),
  gitPrChecks: vi.fn(),
  prMonitorState: vi.fn(),
  prMonitorWatch: vi.fn(),
  prMonitorUnwatch: vi.fn(),
  onPrMonitorState: vi.fn(),
  openExternalUrl: vi.fn(),
}));

vi.mock("@/lib/api", () => apiMock);

import { EnvChangeRequestBlock } from "./EnvChangeRequestBlock";

const SUMMARY_FAIL = {
  pass: 2,
  fail: 2,
  pending: 1,
  skipping: 0,
  cancel: 0,
  total: 5,
  overall: "fail",
};

function prEntry(over: Record<string, unknown> = {}) {
  return {
    number: 58,
    title: "fix(notifications): alert only when Grok App is active",
    url: "https://github.com/o/r/pull/58",
    author: "me",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    headRefName: "feat/notification-timing",
    baseRefName: "main",
    updatedAt: "2026-12-25T02:00:00Z",
    checks: SUMMARY_FAIL,
    ...over,
  };
}

function checksResult(over: Record<string, unknown> = {}) {
  return {
    available: true,
    ghFound: true,
    reason: null,
    prNumber: 58,
    checks: [
      { name: "lint", state: "SUCCESS", bucket: "pass" },
      { name: "unit", state: "FAILURE", bucket: "fail", link: "https://ci/unit" },
      { name: "e2e", state: "PENDING", bucket: "pending" },
    ],
    summary: SUMMARY_FAIL,
    ...over,
  };
}

function watchInfo(prNumber: number, over: Record<string, unknown> = {}) {
  return {
    sessionId: "s1",
    projectPath: "/repo",
    prNumber,
    intervalSecs: 60,
    mountedAt: "2026-12-25T01:00:00Z",
    polls: 1,
    updates: 0,
    terminal: false,
    pending: false,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.isTauri.mockReturnValue(true);
  apiMock.isDesktopHost.mockReturnValue(true);
  apiMock.gitPrList.mockResolvedValue({
    available: true,
    ghFound: true,
    reason: null,
    prs: [],
  });
  apiMock.gitPrChecks.mockResolvedValue(checksResult());
  apiMock.prMonitorState.mockResolvedValue({ sessionId: "s1", watches: [] });
  apiMock.prMonitorWatch.mockResolvedValue({ ok: true });
  apiMock.prMonitorUnwatch.mockResolvedValue({ ok: true, removed: true });
  apiMock.onPrMonitorState.mockResolvedValue(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("EnvChangeRequestBlock", () => {
  it("lists open PRs in the single Pull request block and unfolds CI detail in place", async () => {
    apiMock.gitPrList.mockResolvedValue({
      available: true,
      ghFound: true,
      reason: null,
      prs: [
        prEntry(),
        prEntry({
          number: 12,
          title: "Older PR",
          url: "https://github.com/o/r/pull/12",
          headRefName: "feat/older",
          updatedAt: "2026-12-24T10:00:00Z",
          checks: {
            pass: 3,
            fail: 0,
            pending: 0,
            skipping: 0,
            cancel: 0,
            total: 3,
            overall: "pass",
          },
        }),
      ],
    });
    const onOpenExternal = vi.fn();
    render(
      <EnvChangeRequestBlock
        locale="en"
        active
        sessionId="s1"
        projectPath="/repo"
        isGitProject
        onOpenExternal={onOpenExternal}
      />,
    );

    const list = await screen.findByTestId("env-pr-list");
    expect(screen.getByTestId("env-block-change-request").textContent).toContain(
      "Pull request",
    );
    // One block: the old "Open pull requests" duplicate and the hub link are gone.
    expect(screen.queryByText("Open pull requests")).toBeNull();
    expect(screen.queryByText("Open in PR hub")).toBeNull();
    expect(list.querySelectorAll('[data-testid="env-pr-row"]')).toHaveLength(2);
    expect(screen.getByTestId("env-pr-toggle-58").textContent).toContain("#58");
    expect(screen.getByTestId("env-pr-toggle-58").textContent).not.toContain(
      "feat/notification-timing",
    );
    expect(screen.getByTestId("env-pr-open-58")).toBeTruthy();
    // Newest update first.
    const labels = Array.from(
      list.querySelectorAll('[data-testid="env-pr-toggle-58"], [data-testid="env-pr-toggle-12"]'),
    ).map((el) => el.getAttribute("data-testid"));
    expect(labels).toEqual(["env-pr-toggle-58", "env-pr-toggle-12"]);

    // Clicking the row unfolds it instead of navigating anywhere.
    expect(screen.queryByTestId("env-pr-detail-58")).toBeNull();
    fireEvent.click(screen.getByTestId("env-pr-toggle-58"));
    await screen.findByTestId("env-pr-detail-58");
    expect(apiMock.gitPrChecks).toHaveBeenCalledWith("/repo", 58);
    expect(screen.getByTestId("env-pr-state-58").textContent).toContain("Open");
    const rows = await screen.findByTestId("env-pr-checks-58");
    expect(rows.children).toHaveLength(3);
    expect(rows.children[0]?.textContent).toContain("unit");
    expect(rows.textContent).toContain("lint");
    expect(rows.textContent).toContain("e2e");

    fireEvent.click(screen.getByText("unit"));
    expect(onOpenExternal).toHaveBeenCalledWith("https://ci/unit");
    fireEvent.click(screen.getByTestId("env-pr-open-58"));
    expect(onOpenExternal).toHaveBeenCalledWith("https://github.com/o/r/pull/58");
    expect(screen.queryByTestId("env-pr-detail-58")).not.toBeNull();
    expect(apiMock.gitPrList).toHaveBeenCalledTimes(1);

    // Folding hides the detail again.
    fireEvent.click(screen.getByTestId("env-pr-toggle-58"));
    expect(screen.queryByTestId("env-pr-detail-58")).toBeNull();
  });

  it("toggles watch bells and shows watch hints inline", async () => {
    apiMock.gitPrList.mockResolvedValue({
      available: true,
      ghFound: true,
      reason: null,
      prs: [prEntry()],
    });
    apiMock.prMonitorState
      .mockResolvedValueOnce({ sessionId: "s1", watches: [] })
      .mockResolvedValue({
        sessionId: "s1",
        watches: [
          watchInfo(58, {
            pending: true,
            lastChange: "CI is red (2 failed)",
            snapshot: {
              number: 58,
              title: "fix(notifications): alert only when Grok App is active",
              url: "https://github.com/o/r/pull/58",
              state: "OPEN",
              isDraft: false,
              mergeable: "MERGEABLE",
              headRefName: "feat/notification-timing",
              baseRefName: "main",
              updatedAt: "2026-12-25T02:00:00Z",
              checks: SUMMARY_FAIL,
            },
          }),
        ],
      });

    render(
      <EnvChangeRequestBlock
        locale="en"
        active
        sessionId="s1"
        projectPath="/repo"
        isGitProject
        onOpenExternal={vi.fn()}
      />,
    );
    const bell = await screen.findByTestId("env-pr-watch-58");
    fireEvent.click(bell);
    await waitFor(() =>
      expect(apiMock.prMonitorWatch).toHaveBeenCalledWith({
        sessionId: "s1",
        projectPath: "/repo",
        prNumber: 58,
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("env-pr-watch-58").getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    fireEvent.click(screen.getByTestId("env-pr-toggle-58"));
    await screen.findByTestId("env-pr-watching-58");
    expect(screen.getByTestId("env-watching-count").textContent).toContain(
      "1 watching",
    );
    expect(screen.getByTestId("env-watch-pending").textContent).toContain("1");
    expect(screen.getByTestId("env-watch-last-change").textContent).toContain(
      "CI is red (2 failed)",
    );

    fireEvent.click(screen.getByTestId("env-pr-watch-58"));
    await waitFor(() =>
      expect(apiMock.prMonitorUnwatch).toHaveBeenCalledWith("s1", 58),
    );
  });

  it("shows an inline error when the host refuses a watch", async () => {
    apiMock.gitPrList.mockResolvedValue({
      available: true,
      ghFound: true,
      reason: null,
      prs: [prEntry()],
    });
    apiMock.prMonitorWatch.mockResolvedValue({
      ok: false,
      error: "too many PR watches",
    });
    render(
      <EnvChangeRequestBlock
        locale="en"
        active
        sessionId="s1"
        projectPath="/repo"
        isGitProject
      />,
    );
    fireEvent.click(await screen.findByTestId("env-pr-watch-58"));
    const error = await screen.findByTestId("env-watch-error");
    expect(error.textContent).toContain("too many PR watches");
  });

  it("shows an honest empty state and unavailable reasons", async () => {
    const view = render(
      <EnvChangeRequestBlock
        locale="en"
        active
        sessionId="s1"
        projectPath="/repo"
        isGitProject
      />,
    );
    expect((await screen.findByTestId("env-pr-empty")).textContent).toContain(
      "No open pull requests",
    );

    apiMock.gitPrList.mockResolvedValue({
      available: false,
      ghFound: false,
      reason: "gh not found",
      prs: [],
    });
    fireEvent.click(screen.getByTestId("env-pr-refresh"));
    await waitFor(() => expect(apiMock.gitPrList).toHaveBeenCalledTimes(2));
    const unavailable = await screen.findByTestId("env-pr-unavailable");
    expect(unavailable.textContent).toContain("GitHub CLI not found");

    view.rerender(
      <EnvChangeRequestBlock
        locale="en"
        active
        sessionId="s1"
        projectPath="/repo"
        isGitProject={false}
      />,
    );
    expect((await screen.findByTestId("env-pr-not-git")).textContent).toContain(
      "Not a git repository",
    );
  });

  it("keeps watched PR rows visible when the repo list is unavailable", async () => {
    apiMock.gitPrList.mockResolvedValue({
      available: false,
      ghFound: true,
      reason: "gh pr list failed",
      prs: [],
    });
    apiMock.prMonitorState.mockResolvedValue({
      sessionId: "s1",
      watches: [
        watchInfo(77, {
          snapshot: {
            number: 77,
            title: "Watched while gh list failed",
            url: "https://github.com/o/r/pull/77",
            state: "OPEN",
            isDraft: false,
            mergeable: "UNKNOWN",
            headRefName: "feat/77",
            baseRefName: "main",
            updatedAt: "2026-12-24T10:00:00Z",
            checks: SUMMARY_FAIL,
          },
        }),
      ],
    });
    render(
      <EnvChangeRequestBlock
        locale="en"
        active
        sessionId="s1"
        projectPath="/repo"
        isGitProject
      />,
    );
    await screen.findByTestId("env-pr-unavailable");
    const row = await screen.findByTestId("env-pr-toggle-77");
    expect(row.textContent).toContain("Watched while gh list failed");
  });

  it("does not label a watched PR with no snapshot state as open", async () => {
    apiMock.gitPrList.mockResolvedValue({
      available: false,
      ghFound: true,
      reason: "gh pr list failed",
      prs: [],
    });
    apiMock.prMonitorState.mockResolvedValue({
      sessionId: "s1",
      watches: [
        watchInfo(78, {
          snapshot: {
            number: 78,
            title: "Unknown status PR",
            headRefName: "feat/78",
            baseRefName: "main",
          },
        }),
      ],
    });
    render(
      <EnvChangeRequestBlock
        locale="en"
        active
        sessionId="s1"
        projectPath="/repo"
        isGitProject
      />,
    );
    await screen.findByTestId("env-pr-unavailable");
    fireEvent.click(await screen.findByTestId("env-pr-toggle-78"));
    await screen.findByTestId("env-pr-detail-78");
    expect(screen.queryByTestId("env-pr-state-78")).toBeNull();
  });

  it("polls the PR list and expanded CI detail every 30 seconds while active", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      apiMock.gitPrList.mockResolvedValue({
        available: true,
        ghFound: true,
        reason: null,
        prs: [prEntry()],
      });
      render(
        <EnvChangeRequestBlock
          locale="en"
          active
          sessionId="s1"
          projectPath="/repo"
          isGitProject
        />,
      );
      fireEvent.click(await screen.findByTestId("env-pr-toggle-58"));
      await screen.findByTestId("env-pr-checks-58");
      expect(apiMock.gitPrList).toHaveBeenCalledTimes(1);
      expect(apiMock.gitPrChecks).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(apiMock.gitPrList).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() =>
        expect(apiMock.gitPrChecks.mock.calls.length).toBeGreaterThanOrEqual(2),
      );
      expect(apiMock.gitPrList.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes the list and expanded CI detail from the header button", async () => {
    apiMock.gitPrList.mockResolvedValue({
      available: true,
      ghFound: true,
      reason: null,
      prs: [prEntry()],
    });
    render(
      <EnvChangeRequestBlock
        locale="en"
        active
        sessionId="s1"
        projectPath="/repo"
        isGitProject
      />,
    );
    fireEvent.click(await screen.findByTestId("env-pr-toggle-58"));
    await screen.findByTestId("env-pr-checks-58");
    expect(apiMock.gitPrChecks).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("env-pr-refresh"));
    await waitFor(() => expect(apiMock.gitPrList).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(apiMock.gitPrChecks).toHaveBeenCalledTimes(2));
  });
});
