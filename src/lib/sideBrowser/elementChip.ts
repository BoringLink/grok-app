/**
 * 浏览器元素 chip：把侧工作台浏览器里选中的元素写进 composer 草稿。
 *
 * - Markdown（TipTap）档：写入 `[[el:…]]` token，编辑器渲染成行内原子 chip；
 * - 内置（legacy）档：无法承载行内 chip，改为追加同一段 Agent 描述纯文本。
 *
 * token 的编码 / 解码在 `./descriptor`（纯函数，聊天气泡也在用），这里只负责
 * 落到草稿。规格见 `docs/llm-wiki/side-browser.md` §6。
 */

import { composerEditorKind } from "@/components/composer/editorPref";
import { getDraft, setDraft } from "@/lib/composerDraftStore";
import { refAgentText } from "@/lib/composerRefToken";
import { browserElementToken } from "./descriptor";
import type { BrowserElementDescriptor } from "./types";

export { browserElementToken, parseBrowserElementToken } from "./descriptor";

/** 发送给 Agent 时的结构化元素描述（与 `refAgentText("el", …)` 同一实现）。 */
export function browserElementAgentText(
  descriptor: BrowserElementDescriptor,
): string {
  return refAgentText("el", JSON.stringify(descriptor));
}

/** 追加到草稿末尾；草稿非空且不以空白结尾时补空格，避免 chip 贴在前文上。 */
function appendToDraft(piece: string): void {
  const draft = getDraft();
  const needsSpace = draft.length > 0 && !/\s$/.test(draft);
  setDraft(`${draft}${needsSpace ? " " : ""}${piece} `);
}

/**
 * 把选中元素交给输入框。返回实际落地形态，供选择面板提示用户
 * （内置档拿到的是文本而不是 chip）。
 */
export function insertBrowserElementChip(
  descriptor: BrowserElementDescriptor,
): { inserted: "chip" | "text" } {
  if (composerEditorKind() === "tiptap") {
    appendToDraft(browserElementToken(descriptor));
    return { inserted: "chip" };
  }
  appendToDraft(browserElementAgentText(descriptor));
  return { inserted: "text" };
}
