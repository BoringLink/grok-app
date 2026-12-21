import { describe, expect, it } from "vitest";
import { createT } from "@/i18n";
import type { SessionRow } from "@/lib/app/sidebarModels";
import type { ChatMessage, PermissionPayload, AskUserPayload } from "@/lib/session";
import {
  buildAskUserNotification,
  buildAskUserPreview,
  buildPermissionNotification,
  buildPermissionPreview,
  buildPlanReadyNotification,
  buildTurnDoneNotification,
  collapseNotificationText,
  extractAssistantPreview,
  markdownToNotificationPreview,
  resolveNotificationTitle,
  sessionTitleForNotification,
  truncateNotificationText,
  NOTIFY_BODY_MAX,
} from "./notifyContent";

const tr = createT("en");

function sessionRow(over: Partial<SessionRow> = {}): SessionRow {
  return {
    id: "sess-1",
    title: "Fix login flow",
    projectId: "p1",
    updatedAt: "2026-12-21T00:00:00.000Z",
    ...over,
  };
}

describe("markdownToNotificationPreview", () => {
  it("strips markdown noise and collapses whitespace", () => {
    const preview = markdownToNotificationPreview(
      "## Summary\n\n- **Fixed** the [login bug](https://example.com)\n- Ran `npm test`\n\n```ts\nconst x = 1;\n```",
    );
    expect(preview).toContain("Summary");
    expect(preview).toContain("Fixed the login bug");
    expect(preview).toContain("Ran npm test");
    expect(preview).not.toContain("**");
    expect(preview).not.toContain("https://");
    expect(preview).not.toContain("```");
    expect(preview).not.toMatch(/\n/);
  });

  it("handles empty and non-string input", () => {
    expect(markdownToNotificationPreview("   ")).toBe("");
    expect(markdownToNotificationPreview(null)).toBe("");
    expect(markdownToNotificationPreview(undefined)).toBe("");
  });

  it("truncates within the body cap", () => {
    const long = "word ".repeat(100);
    const preview = markdownToNotificationPreview(long);
    expect(Array.from(preview).length).toBeLessThanOrEqual(NOTIFY_BODY_MAX);
    expect(preview.endsWith("…")).toBe(true);
  });
});

describe("small text helpers", () => {
  it("collapses control characters and whitespace", () => {
    expect(collapseNotificationText("  a\n\t b  ")).toBe("a b");
  });

  it("truncates by code point", () => {
    expect(truncateNotificationText("abcdef", 4)).toBe("abc…");
    expect(truncateNotificationText("abc", 4)).toBe("abc");
  });

  it("resolves title with untitled fallback", () => {
    expect(resolveNotificationTitle(tr, "  My   chat ")).toBe("My chat");
    expect(resolveNotificationTitle(tr, "   ")).toBe("Untitled chat");
    expect(resolveNotificationTitle(tr, null)).toBe("Untitled chat");
  });

  it("prefers sidebar row title, then fallback", () => {
    expect(
      sessionTitleForNotification([sessionRow()], "sess-1", "Snapshot title"),
    ).toBe("Fix login flow");
    expect(
      sessionTitleForNotification([sessionRow()], "sess-2", "Snapshot title"),
    ).toBe("Snapshot title");
    expect(sessionTitleForNotification([], "sess-2")).toBeNull();
  });
});

describe("extractAssistantPreview", () => {
  it("uses the latest non-error assistant content", () => {
    const messages: ChatMessage[] = [
      { id: "1", role: "assistant", content: "Old answer" },
      { id: "2", role: "assistant", content: "" },
      { id: "3", role: "assistant", content: "**Done** — tests pass." },
      { id: "4", role: "assistant", content: "Broken", isError: true },
      { id: "5", role: "user", content: "Thanks" },
    ];
    expect(extractAssistantPreview(messages)).toBe("Done — tests pass.");
  });

  it("returns empty when nothing usable exists", () => {
    expect(extractAssistantPreview(null)).toBe("");
    expect(
      extractAssistantPreview([{ id: "1", role: "assistant", content: "  " }]),
    ).toBe("");
  });
});

describe("notification content builders", () => {
  it("builds a structured turn-done notification", () => {
    const notify = buildTurnDoneNotification({
      tr,
      sessionId: "sess-1",
      sessionTitle: "Fix login flow",
      messages: [
        { id: "1", role: "assistant", content: "Refactored the login screen." },
      ],
    });
    expect(notify).toEqual({
      kind: "turn_done",
      title: "Fix login flow",
      subtitle: "Turn complete",
      body: "Refactored the login screen.",
      tag: "turn-done-sess-1",
      sessionId: "sess-1",
    });
  });

  it("falls back to the generic body when no reply text exists", () => {
    const notify = buildTurnDoneNotification({
      tr,
      sessionId: "sess-1",
      sessionTitle: "Fix login flow",
    });
    expect(notify.body).toBe("Session is ready for the next message.");
  });

  it("builds permission detail from title and preview", () => {
    const payload: PermissionPayload = {
      rpcId: 7,
      sessionId: "sess-1",
      toolCallId: "tc1",
      toolName: "shell",
      title: "Run command",
      preview: "npm test",
      scopeKey: "k",
      options: [],
    };
    expect(buildPermissionPreview(payload)).toBe("Run command — npm test");
    const notify = buildPermissionNotification({
      tr,
      sessionId: "sess-1",
      sessionTitle: "Fix login flow",
      payload,
    });
    expect(notify.kind).toBe("permission");
    expect(notify.subtitle).toBe("Permission needed");
    expect(notify.body).toBe("Run command — npm test");
    expect(notify.tag).toBe("permission-sess-1");
  });

  it("falls back to permission payload when preview is empty", () => {
    expect(
      buildPermissionPreview({
        title: "",
        preview: "",
        toolName: "read_file",
      }),
    ).toBe("read_file");
  });

  it("builds ask-user content from questions", () => {
    const payload: AskUserPayload = {
      rpcId: 3,
      sessionId: "sess-1",
      questions: [
        { id: "q1", question: "Use SQLite or Postgres?", options: [] },
        { id: "q2", question: "Which schema?", options: [] },
      ],
    };
    expect(buildAskUserPreview(payload)).toBe(
      "Use SQLite or Postgres? · Which schema?",
    );
    const notify = buildAskUserNotification({
      tr,
      sessionId: "sess-1",
      sessionTitle: "Fix login flow",
      payload,
    });
    expect(notify.kind).toBe("ask_user");
    expect(notify.subtitle).toBe("Question from agent");
    expect(notify.body).toBe("Use SQLite or Postgres? · Which schema?");
    expect(notify.tag).toBe("ask-user-sess-1");
  });

  it("builds plan-ready content and falls back when plan has no text", () => {
    const notify = buildPlanReadyNotification({
      tr,
      sessionId: "sess-1",
      sessionTitle: "Fix login flow",
      planPreview: "## Plan\n\n1. Add tests",
      rpcId: 9,
    });
    expect(notify.kind).toBe("plan_ready");
    expect(notify.subtitle).toBe("Plan ready for review");
    expect(notify.body).toBe("Plan Add tests");
    expect(notify.tag).toBe("plan-ready-sess-1");

    const fallback = buildPlanReadyNotification({
      tr,
      sessionId: "sess-1",
    });
    expect(fallback.body).toBe("The plan is ready to review.");
  });
});
