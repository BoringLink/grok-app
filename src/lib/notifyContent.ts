/**
 * Structured desktop-notification content.
 *
 * Every notification answers three questions in order:
 * - title: which chat/session it belongs to;
 * - subtitle (type): what happened (turn done / permission / question / plan);
 * - body (content): the actual reply excerpt, tool request, or question.
 *
 * Pure helpers so callers stay thin and unit tests need no DOM/Tauri.
 */
import type { createT } from "@/i18n";
import type { SessionRow } from "@/lib/app/sidebarModels";
import type { ChatMessage } from "@/lib/session";
import type { AskUserPayload, PermissionPayload } from "@/lib/session";
import type { DesktopNotifyKind } from "@/lib/desktopNotify";

type TFn = ReturnType<typeof createT>;

export const NOTIFY_TITLE_MAX = 72;
export const NOTIFY_SUBTITLE_MAX = 48;
export const NOTIFY_BODY_MAX = 180;

export type NotifyPayload = {
  kind: DesktopNotifyKind;
  title: string;
  subtitle: string;
  body: string;
  tag: string;
  sessionId: string | null;
};

/** Trim and collapse whitespace without touching inner punctuation. */
export function collapseNotificationText(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .trim();
}

/** Truncate by code point so emoji / CJK stay intact; adds an ellipsis. */
export function truncateNotificationText(
  text: string,
  maxChars: number,
): string {
  if (maxChars <= 0) return "";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`;
}

/**
 * Convert Markdown to a clean one-paragraph notification preview: strip
 * formatting noise (fences, headings, list markers, emphasis, links, HTML)
 * while keeping the words the user cares about.
 */
export function markdownToNotificationPreview(
  markdown: string | null | undefined,
  maxChars: number = NOTIFY_BODY_MAX,
): string {
  if (typeof markdown !== "string" || !markdown.trim()) return "";
  const cleaned = markdown
    .replace(/\r\n?/g, "\n")
    // fenced code blocks: keep the code text, drop fence lines/lang tags
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/~~~[^\n]*\n?/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^\s{0,3}(?:[-*_]\s*){3,}$/gm, " ")
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/[*~`]+/g, "")
    // Keep underscores inside identifiers (read_file); only drop paired
    // emphasis wrappers around words/phrases.
    .replace(/(^|[\s([{])_([^_\n]+)_(?=[\s.,;:!?)\]}]|$)/g, "$1$2")
    .replace(/(^|[\s([{])__([^_\n]+)__(?=[\s.,;:!?)\]}]|$)/g, "$1$2")
    .replace(/\|/g, " ")
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1");
  return truncateNotificationText(
    collapseNotificationText(cleaned),
    maxChars,
  );
}

/** Localized event-type label shown as the notification subtitle. */
export function notifyTypeLabel(tr: TFn, kind: DesktopNotifyKind): string {
  switch (kind) {
    case "turn_done":
      return tr("notify.type.turnDone");
    case "permission":
      return tr("notify.permissionTitle");
    case "ask_user":
      return tr("notify.askUserTitle");
    case "plan_ready":
      return tr("plan.ready");
  }
}

/** Headline: session title when known, localized untitled fallback otherwise. */
export function resolveNotificationTitle(
  tr: TFn,
  sessionTitle: string | null | undefined,
): string {
  const title = collapseNotificationText(sessionTitle ?? "");
  if (title) return truncateNotificationText(title, NOTIFY_TITLE_MAX);
  return truncateNotificationText(tr("notify.untitledSession"), NOTIFY_TITLE_MAX);
}

/** Look up the chat title from the sidebar rows. */
export function sessionTitleForNotification(
  sessions: readonly SessionRow[] | null | undefined,
  sessionId: string | null | undefined,
  fallbackTitle?: string | null,
): string | null {
  const sid = normalizeId(sessionId);
  if (sid && Array.isArray(sessions)) {
    const row = sessions.find((s) => s.id === sid);
    const title = collapseNotificationText(row?.title ?? "");
    if (title) return title;
  }
  const fallback = collapseNotificationText(fallbackTitle ?? "");
  return fallback || null;
}

function normalizeId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const id = raw.trim();
  return id || null;
}

/** Latest non-error assistant reply rendered as a compact preview. */
export function extractAssistantPreview(
  messages: readonly ChatMessage[] | null | undefined,
): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== "assistant" || msg.marker || msg.isError) continue;
    const preview = markdownToNotificationPreview(msg.content, NOTIFY_BODY_MAX);
    if (preview) return preview;
  }
  return "";
}

/** Permission request detail: action title + preview (command/path/diff). */
export function buildPermissionPreview(
  payload: Pick<PermissionPayload, "title" | "preview" | "toolName">,
): string {
  const title = markdownToNotificationPreview(payload.title, NOTIFY_BODY_MAX);
  const preview = markdownToNotificationPreview(
    payload.preview,
    NOTIFY_BODY_MAX,
  );
  if (
    title &&
    preview &&
    !preview.includes(title) &&
    !title.includes(preview)
  ) {
    return truncateNotificationText(
      `${title} — ${preview}`,
      NOTIFY_BODY_MAX,
    );
  }
  const fallback = preview || title || markdownToNotificationPreview(payload.toolName, NOTIFY_BODY_MAX);
  return fallback;
}

/** First question(s) the agent is blocked on. */
export function buildAskUserPreview(
  payload: Pick<AskUserPayload, "questions">,
): string {
  const questions = Array.isArray(payload.questions)
    ? payload.questions
        .map((q) => collapseNotificationText(q?.question ?? ""))
        .filter(Boolean)
    : [];
  if (questions.length === 0) return "";
  return truncateNotificationText(
    questions.join(" · "),
    NOTIFY_BODY_MAX,
  );
}

type BaseInput = {
  tr: TFn;
  sessionId?: string | null;
  sessionTitle?: string | null;
};

function basePayload(
  input: BaseInput,
  kind: DesktopNotifyKind,
  options: { body: string; tagSuffix: string },
): NotifyPayload {
  const sid = normalizeId(input.sessionId);
  return {
    kind,
    title: resolveNotificationTitle(input.tr, input.sessionTitle),
    subtitle: notifyTypeLabel(input.tr, kind),
    body:
      truncateNotificationText(
        collapseNotificationText(options.body),
        NOTIFY_BODY_MAX,
      ) || fallbackBody(input.tr, kind),
    tag: `${kind.replace(/_/g, "-")}-${sid ?? options.tagSuffix}`,
    sessionId: sid,
  };
}

function fallbackBody(tr: TFn, kind: DesktopNotifyKind): string {
  switch (kind) {
    case "turn_done":
      return tr("notify.turnDoneBody");
    case "permission":
      return tr("notify.permissionBody");
    case "ask_user":
      return tr("notify.askUserBody");
    case "plan_ready":
      return tr("notify.planReadyBody");
  }
}

export function buildTurnDoneNotification(
  input: BaseInput & { messages?: readonly ChatMessage[] | null },
): NotifyPayload {
  return basePayload(input, "turn_done", {
    body: extractAssistantPreview(input.messages),
    tagSuffix: "app",
  });
}

export function buildPermissionNotification(
  input: BaseInput & { payload: PermissionPayload },
): NotifyPayload {
  return basePayload(input, "permission", {
    body: buildPermissionPreview(input.payload),
    tagSuffix: `${input.payload.rpcId}`,
  });
}

export function buildAskUserNotification(
  input: BaseInput & { payload: AskUserPayload },
): NotifyPayload {
  return basePayload(input, "ask_user", {
    body: buildAskUserPreview(input.payload),
    tagSuffix: `${input.payload.rpcId}`,
  });
}

export function buildPlanReadyNotification(
  input: BaseInput & { planPreview?: string | null; rpcId?: number | null },
): NotifyPayload {
  return basePayload(input, "plan_ready", {
    body: markdownToNotificationPreview(input.planPreview, NOTIFY_BODY_MAX),
    tagSuffix: `${input.rpcId ?? "plan"}`,
  });
}
