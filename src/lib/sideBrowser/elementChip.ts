/**
 * 浏览器元素 chip：把侧工作台浏览器里选中的元素以 `[[el:…]]` token 写进
 * composer 草稿，编辑器渲染成行内原子 chip。
 *
 * token 的编码 / 解码在 `./descriptor`（纯函数，聊天气泡也在用），这里只负责
 * 落到草稿。规格见 `docs/llm-wiki/side-browser.md` §6。
 */

import { getDraft, setDraft } from "@/lib/composerDraftStore";
import { browserElementToken } from "./descriptor";
import type { BrowserElementDescriptor } from "./types";

export { browserElementToken, parseBrowserElementToken } from "./descriptor";

/** 追加到草稿末尾；草稿非空且不以空白结尾时补空格，避免 chip 贴在前文上。 */
function appendToDraft(piece: string): void {
  const draft = getDraft();
  const needsSpace = draft.length > 0 && !/\s$/.test(draft);
  setDraft(`${draft}${needsSpace ? " " : ""}${piece} `);
}

/** 把选中元素以 chip token 交给输入框。 */
export function insertBrowserElementChip(
  descriptor: BrowserElementDescriptor,
): void {
  appendToDraft(browserElementToken(descriptor));
}
