/**
 * Composer draft document model: text segments + inline skill / reference chips.
 * Storage / user bubbles use stable tokens `[[skill:name]]` / `[[file:…]]`.
 * Agent prompts serialize skills as `/name` and references as `@path`.
 */

import {
  isExternalHttpUrl,
  refAgentText,
  REF_TOKEN_RE,
  refTokenText,
  unescapeRefValue,
  type RefKind,
} from "./composerRefToken";
import { isBrowserElementDescriptor } from "./sideBrowser/descriptor";

/**
 * 段落模型（与上游一致）：正文 / skill / plugin / 已挂载聊天。
 *
 * **不含**内联引用段 —— 基版本 API 的消费方建立在「只有这几种段」的假设上
 * （遍历时段落一定带 `text`）。引用段走 {@link RefSegment} /
 * {@link AnyDraftSegment}，由 ref-aware 的 API 处理；基版本 API 会把引用段降级
 * 成纯文本。
 */
export type DraftSegment =
  | { type: "text"; text: string }
  | { type: "skill"; name: string }
  | { type: "plugin"; name: string }
  | { type: "chat"; sessionId: string; scope?: "recent" | "user" | "full" };

/**
 * 内联文件 / 目录 / URL 引用。存储态是 `[[file:…]]` 形式的 token，
 * 发送给 CLI 时转成 `@路径`（URL 即其本身），位置保持在正文中说到的位置。
 */
export type RefSegment = { type: "ref"; kind: RefKind; value: string };

/** 含引用段的超集：ref-aware API 的入参 / 出参类型。 */
export type AnyDraftSegment = DraftSegment | RefSegment;

/** Skill name character class: letters, digits, `_` `.` `:` `-`. */
export const SKILL_NAME_RE = /[a-zA-Z0-9_.:-]+/;

const SKILL_TOKEN_RE = /\[\[skill:([a-zA-Z0-9_.:-]+)\]\]/g;
const PLUGIN_TOKEN_RE = /\[\[plugin:([a-zA-Z0-9_.:-]+)\]\]/g;

/**
 * Combined skill + plugin + attached-chat + ref tokens, in document order.
 * 分组顺序必须与 {@link parseStoredContent} 的读取顺序一致。
 */
const STORED_TOKEN_RE =
  /\[\[skill:([a-zA-Z0-9_.:-]+)\]\]|\[\[plugin:([a-zA-Z0-9_.:-]+)\]\]|\[\[chat:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?::(recent|user|full))?\]\]|\[\[(file|dir|url|el):([^\]\r\n]*)\]\]/g;

/**
 * Slash names that are App/Build commands, not skill chips, when rehydrating
 * agent-form history (`/name` lines saved from session_send).
 */
const NON_SKILL_SLASH = new Set(
  [
    "goal",
    "plan",
    "compact",
    "status",
    "mcp",
    "doctor",
    "new",
    "newchat",
    "automations",
    "workflow",
    "workflows",
    "settings",
    "yolo",
    "always-approve",
    "loop",
    "model",
    "effort",
    "help",
    "clear",
    "resume",
    "export",
    "copy",
    "find",
    "history",
    "feedback",
    "live-voice",
    "livevoice",
    "attach-chat",
    "attachchat",
  ].map((s) => s.toLowerCase()),
);

/**
 * Convert agent-form user text (`/skill-name\nbody`) into display tokens
 * (`[[skill:name]]\nbody`) so history bubbles can render chips.
 * Already-tokenized content is left unchanged.
 */
export function hydrateDisplayContent(content: string): string {
  if (!content) return content;
  // 引用不需要在这里还原：本应用写 journal 时用的是**显示态**（`display_text`），
  // file / dir 引用落盘就是 `[[file:…]]` 形态，读回来直接就是 token。
  // 反过来把正文里的 `@绝对路径` 猜成引用是不可取的：那会让「用户真写了
  // `@/usr/bin/foo`」的普通叙述在所有人的会话里变成 chip（与用哪套输入框编辑器无关）。
  // 已 token 化（本应用写的 journal）直接放行；下面只处理 agent 形态的 skill 行。
  if (content.includes("[[skill:")) return content;
  if (!content.startsWith("/") && !content.includes("/goal")) return content;

  let rest = content;
  // Drop goal mode prefix from display hydration (mode is session chrome, not a chip).
  if (rest.startsWith("/goal\n")) {
    rest = rest.slice("/goal\n".length);
  } else if (rest === "/goal") {
    return content;
  }

  const nl = rest.indexOf("\n");
  const firstLine = (nl === -1 ? rest : rest.slice(0, nl)).trim();
  const body = nl === -1 ? "" : rest.slice(nl + 1);

  if (!firstLine) return content;

  const parts = firstLine.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return content;
  if (!parts.every((p) => /^\/[a-zA-Z0-9_.:-]+$/.test(p))) return content;

  const names = parts.map((p) => p.slice(1));
  // Require at least one invocable skill; skip pure built-in command lines.
  const skillNames = names.filter(
    (n) => !NON_SKILL_SLASH.has(n.toLowerCase()),
  );
  if (skillNames.length === 0) return content;
  // Only convert when every first-line token is a skill (not mixed with builtins).
  if (skillNames.length !== names.length) return content;

  const chips = skillNames.map((n) => `[[skill:${n}]]`).join("");
  if (!body) return chips;
  // Preserve body; chips sit before the rest of the message.
  return `${chips}\n${body}`;
}

/** Parse user message for display/edit (hydrates agent-form history first). */
export function parseUserMessageContent(content: string): DraftSegment[] {
  return parseStoredContent(hydrateDisplayContent(content));
}

/** Empty draft (no segments). */
export function emptyDraft(): DraftSegment[] {
  return [];
}

/** Single text segment, or empty draft when text is empty. */
export function draftFromPlainText(text: string): DraftSegment[] {
  if (!text) return [];
  return [{ type: "text", text }];
}

/**
 * Parse stored content with `[[skill:name]]` tokens into segments.
 * Invalid / incomplete tokens stay as plain text.
 */
/** 与 {@link parseUserMessageContent} 同一实现，但保留引用段（聊天侧 / TipTap 侧）。 */
export function parseUserMessageContentWithRefs(
  content: string,
): AnyDraftSegment[] {
  return parseStoredContentWithRefs(hydrateDisplayContent(content));
}

export function parseStoredContent(content: string): DraftSegment[] {
  // 基版本（上游签名）：引用段降级为它的 token 文本，旧编辑器不会拿到 ref 段。
  return parseStoredContentWithRefs(content).map((s) =>
    s.type === "ref"
      ? { type: "text" as const, text: refTokenText(s.kind, s.value) }
      : s,
  );
}

/** 与 {@link parseStoredContent} 同一实现，但保留引用段（我们侧使用）。 */
function isValidElementDescriptor(value: string): boolean {
  try {
    return isBrowserElementDescriptor(JSON.parse(value));
  } catch {
    return false;
  }
}

export function parseStoredContentWithRefs(content: string): AnyDraftSegment[] {
  if (!content) return [];
  if (
    !content.includes("[[skill:") &&
    !content.includes("[[plugin:") &&
    !content.includes("[[chat:") &&
    !content.includes("[[file:") &&
    !content.includes("[[dir:") &&
    !content.includes("[[url:") &&
    !content.includes("[[el:")
  ) {
    return [{ type: "text", text: content }];
  }
  const segments: AnyDraftSegment[] = [];
  let last = 0;
  const re = new RegExp(STORED_TOKEN_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    if (m.index > last) {
      segments.push({ type: "text", text: content.slice(last, m.index) });
    }
    if (m[1]) {
      segments.push({ type: "skill", name: m[1] });
    } else if (m[2]) {
      segments.push({ type: "plugin", name: m[2] });
    } else if (m[3]) {
      const scope =
        m[4] === "user" || m[4] === "full" || m[4] === "recent"
          ? m[4]
          : undefined;
      segments.push({
        type: "chat",
        sessionId: m[3],
        scope: scope === "recent" ? undefined : scope,
      });
    } else if (m[5]) {
      const kind = m[5] as RefKind;
      const value = unescapeRefValue(m[6] ?? "");
      // 恢复入口（历史 / 草稿）也校验协议：手改过的存储态可能带
      // `[[url:javascript:…]]`，不校验就会渲染成一个可点击语义的 chip（C11）。
      if (
        (kind === "url" && !isExternalHttpUrl(value)) ||
        (kind === "el" && !isValidElementDescriptor(value))
      ) {
        segments.push({ type: "text", text: m[0] });
      } else {
        segments.push({ type: "ref", kind, value });
      }
    }
    last = m.index + m[0].length;
  }
  if (last < content.length) {
    segments.push({ type: "text", text: content.slice(last) });
  }
  return segments;
}

/** Serialize segments back to stored form (`[[skill:name]]` / `[[file:…]]` tokens). */
export function serializeStored(segments: AnyDraftSegment[]): string {
  return segments
    .map((s) => {
      if (s.type === "text") return s.text;
      if (s.type === "skill") return `[[skill:${s.name}]]`;
      if (s.type === "plugin") return `[[plugin:${s.name}]]`;
      if (s.type === "ref") return refTokenText(s.kind, s.value);
      return s.scope && s.scope !== "recent"
        ? `[[chat:${s.sessionId}:${s.scope}]]`
        : `[[chat:${s.sessionId}]]`;
    })
    .join("");
}

/**
 * Replace `[[skill:name]]` with `/name` in place for one-line previews
 * (queue strip, titles). Keeps surrounding text order — unlike
 * {@link serializeForAgent}, which groups skills first.
 */
export function previewStoredAsSlash(stored: string): string {
  if (!stored) return stored;
  return stored
    .replace(new RegExp(SKILL_TOKEN_RE.source, "g"), "/$1")
    .replace(new RegExp(PLUGIN_TOKEN_RE.source, "g"), "/$1")
    .replace(
      /\[\[chat:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?::(recent|user|full))?\]\]/g,
      "",
    )
    // 引用 token 预览成它发送时的样子（`@路径` / URL），否则会漏出原始 token。
    .replace(
      new RegExp(REF_TOKEN_RE.source, "g"),
      (match, kind: RefKind, value: string) => {
        const decoded = unescapeRefValue(value);
        if (kind === "el" && !isValidElementDescriptor(decoded)) return match;
        return refAgentText(kind, decoded);
      },
    )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/^\n+/, "")
    .trim();
}

/**
 * Text of text segments only (skills omitted).
 * Do not use alone for "has content" when skills may be present — use `isDraftEmpty`.
 */
export function plainTextOf(segments: AnyDraftSegment[]): string {
  return segments
    .filter((s): s is { type: "text"; text: string } => s.type === "text")
    .map((s) => s.text)
    .join("");
}

/**
 * 供纯文本编辑（行内编辑用户消息）使用的正文：引用段渲染成其 agent 形态
 * （`@绝对路径` / URL 本身）留在**原位**，而不是像 {@link plainTextOf} 那样被丢掉。
 *
 * 行内编辑用的是 textarea，无法承载原子 chip；引用必须在正文里可读、可改，
 * 位置也不能挪（「在 @a.ts 中找到」换个位置就成了另一句话）。
 */
export function editableTextOf(segments: AnyDraftSegment[]): string {
  return segments
    .map((s) => {
      if (s.type === "text") return s.text;
      if (s.type === "ref") return refAgentText(s.kind, s.value);
      return "";
    })
    .join("");
}

/**
 * {@link editableTextOf} 的逆操作：把编辑后的纯文本切回段落，其中**原文里出现过
 * 的引用**按其 agent 形态逐个认回，位置不变。
 *
 * 只认 `refs` 里给出的那几个具体字符串（来自解析过的原文），所以不会把用户随手
 * 写的 `@某人`、`@/goal` 误判成引用（验收 C9）。用户在编辑框里改掉或删掉的引用
 * 认不回来，就按普通文本留下 —— 不猜、不补。
 */
export function segmentsFromEditedText(
  text: string,
  refs: readonly RefSegment[],
): AnyDraftSegment[] {
  if (refs.length === 0) return text ? [{ type: "text", text }] : [];
  const segments: AnyDraftSegment[] = [];
  let cursor = 0;
  for (const ref of refs) {
    const needle = refAgentText(ref.kind, ref.value);
    if (!needle) continue;
    const at = text.indexOf(needle, cursor);
    if (at === -1) continue;
    if (at > cursor) segments.push({ type: "text", text: text.slice(cursor, at) });
    segments.push(ref);
    cursor = at + needle.length;
  }
  if (cursor < text.length) segments.push({ type: "text", text: text.slice(cursor) });
  return mergeAdjacentText(segments);
}

/** Empty when there are no skills, no attached chats, and no non-whitespace text. */
export function isDraftEmpty(segments: AnyDraftSegment[]): boolean {
  for (const s of segments) {
    if (
      s.type === "skill" ||
      s.type === "plugin" ||
      s.type === "chat" ||
      // 只引用一个文件也是可发送内容（发送时会变成 `@路径`）。
      (s.type === "ref" && s.value.trim() !== "")
    ) {
      return false;
    }
    if (s.type === "text" && s.text.trim() !== "") return false;
  }
  return true;
}

/**
 * Build the string sent to the agent:
 * - skills in order as `/name`, space-joined
 * - then `\n` + joined text parts (ends trimmed; internal newlines kept)
 * - `goalMode` prefixes `/goal\n`
 */
export function serializeForAgent(
  segments: AnyDraftSegment[],
  opts?: { goalMode?: boolean; pluginSkills?: Record<string, string[]> },
): string {
  const pluginSkills = opts?.pluginSkills ?? {};
  const covered = new Set<string>();
  for (const s of segments) {
    if (s.type !== "plugin") continue;
    for (const n of pluginSkills[s.name] ?? []) {
      covered.add(n.toLowerCase());
    }
  }
  const skillTokens: string[] = [];
  const seenSkill = new Set<string>();
  const pushSkill = (name: string) => {
    const key = name.toLowerCase();
    if (!name || seenSkill.has(key)) return;
    seenSkill.add(key);
    skillTokens.push(`/${name}`);
  };
  const textParts: string[] = [];
  for (const s of segments) {
    if (s.type === "plugin") {
      for (const n of pluginSkills[s.name] ?? []) pushSkill(n);
    } else if (s.type === "skill") {
      if (covered.has(s.name.toLowerCase())) continue;
      pushSkill(s.name);
    } else if (s.type === "ref") {
      // 引用保持在正文里说到的位置（不是像 skill 那样提到最前），
      // 否则「在 @文件 中找到…」会被打乱成「@文件 在 中找到…」。
      textParts.push(refAgentText(s.kind, s.value));
    } else if (s.type === "text") textParts.push(s.text);
  }

  const skillsPart = skillTokens.join(" ");
  // Trim only leading/trailing whitespace; keep internal newlines.
  const textPart = textParts.join("").replace(/^\s+/, "").replace(/\s+$/, "");

  let body: string;
  if (skillsPart && textPart) body = `${skillsPart}\n${textPart}`;
  else if (skillsPart) body = skillsPart;
  else body = textPart;

  if (opts?.goalMode) {
    return body ? `/goal\n${body}` : "/goal";
  }
  return body;
}

/**
 * Replace the active slash range `[slashStart, slashEnd)` with a skill token
 * plus a trailing space.
 */
export function applySkillAtSlash(
  stored: string,
  slashStart: number,
  slashEnd: number,
  skillName: string,
): string {
  const token = `[[skill:${skillName}]] `;
  return stored.slice(0, slashStart) + token + stored.slice(slashEnd);
}

export function applyPluginAtSlash(
  stored: string,
  slashStart: number,
  slashEnd: number,
  pluginName: string,
): string {
  const token = `[[plugin:${pluginName}]] `;
  return stored.slice(0, slashStart) + token + stored.slice(slashEnd);
}

/**
 * Normalize contenteditable plain text without changing newline structure.
 * Fullwidth solidus → `/` (1:1); drop zero-width / object-replacement ghosts.
 */
export function normalizeEditorPlainText(t: string): string {
  return t
    .replace(/\u00a0/g, " ")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\uFF0F/g, "/") // fullwidth solidus
    .replace(/[\u200B-\u200D\uFEFF\u2060\uFFFC]/g, ""); // zero-width + ORC
}

/**
 * Detect an active slash token at the end of `textBeforeCursor`.
 * `/` must be at index 0 or immediately after whitespace.
 * Query is the non-whitespace rest after `/`.
 * Returns null when there is no active slash (e.g. `https://`).
 *
 * Without trimming trailing whitespace, `/目标\n` fails the `$` anchor and
 * filtering looks "broken".
 *
 * Indices are on the trailing-whitespace-trimmed form of the input (after
 * 1:1 fullwidth `/` and zero-width strip). Prefer {@link detectSlashRangeOnStored}
 * when applying mutations so `end` is exact on the stored draft.
 *
 * Pass **text before the caret** (not necessarily the full draft) so a `/query`
 * in the middle of the message — after a newline or space — still opens the panel.
 */
export function detectSlashQuery(
  textBeforeCursor: string,
): { start: number; query: string } | null {
  const range = detectSlashRangeOnStored(textBeforeCursor);
  if (!range) return null;
  return { start: range.start, query: range.query };
}

/**
 * Slash range on **stored draft form** (or the stored prefix before the caret).
 * Trailing whitespace is ignored for matching only; `start`/`end` are never
 * taken from a newline-collapsed rewrite of the body.
 *
 * `end` is exclusive and equals `start + 1 + query.length` (the `/query` span).
 *
 * When `text` is only the prefix before the caret, indices are also valid in the
 * full draft (prefix is a stored-form prefix of the full string).
 */
export function detectSlashRangeOnStored(
  stored: string,
): { start: number; query: string; end: number } | null {
  if (!stored) return null;
  // 1:1 / ghost cleanup only — do not collapse newlines or drop blank lines.
  const cleaned = normalizeEditorPlainText(stored);
  // Trim trailing whitespace for `$` match without rewriting the body prefix.
  let endExclusive = cleaned.length;
  while (endExclusive > 0) {
    const ch = cleaned.charCodeAt(endExclusive - 1);
    // space, tab, LF, CR, NBSP (NBSP already mapped to space in normalize)
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      endExclusive -= 1;
      continue;
    }
    break;
  }
  const head = cleaned.slice(0, endExclusive);
  const m = /(^|[\s])\/([^\s]*)$/u.exec(head);
  if (!m) return null;
  const start = m.index + m[1]!.length;
  const query = m[2]!;
  const end = start + 1 + query.length;
  return { start, query, end };
}

/** Collapse consecutive text segments into one. */
export function mergeAdjacentText(segments: AnyDraftSegment[]): AnyDraftSegment[] {
  if (segments.length === 0) return [];
  const out: AnyDraftSegment[] = [];
  for (const s of segments) {
    const prev = out[out.length - 1];
    if (s.type === "text" && prev?.type === "text") {
      out[out.length - 1] = { type: "text", text: prev.text + s.text };
    } else {
      out.push(s);
    }
  }
  return out;
}

/**
 * Simple editor projection: text as-is, skills as `[[skill:name]]`.
 * Same wire form as `serializeStored`.
 */
export function segmentsToPlainEditorText(segments: AnyDraftSegment[]): string {
  return serializeStored(segments);
}
