/**
 * @vitest-environment jsdom
 *
 * 行内代码：闭合反引号 + 空格才渲染，且右边界不「续写」。
 *
 * 内置规则在敲下闭合反引号时就应用 code mark；这里要求再补一个空格。触发的空格
 * 只作为手势，不写入文档。渲染后光标可能停在片段末尾（离开编辑器再点回来），
 * `inclusive: false` 保证后续输入回到正文；光标真正落在片段内部时仍然继续写代码。
 */
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/react";
import type { EditorView } from "@tiptap/pm/view";
import { buildComposerExtensions } from "@/components/composer/tiptap/composerExtensions";

let editor: Editor | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  editor?.destroy();
  editor = null;
  host?.remove();
  host = null;
});

function makeEditor(): Editor {
  host = document.createElement("div");
  document.body.appendChild(host);
  return new Editor({
    element: host,
    extensions: buildComposerExtensions({ showPlaceholderWhenEditable: false }),
    content: "",
    editable: true,
  });
}

function typeText(view: EditorView, text: string): void {
  for (const ch of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (f) =>
      f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)),
    );
    if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
  }
}

function codeTexts(ed: Editor): string[] {
  const out: string[] = [];
  ed.state.doc.descendants((node) => {
    if (!node.isText) return;
    if (node.marks.some((m) => m.type.name === "code")) out.push(node.text ?? "");
  });
  return out;
}

function markdownOf(ed: Editor): string {
  const raw = (ed.storage as { markdown?: { getMarkdown?: () => unknown } })
    .markdown?.getMarkdown?.();
  return typeof raw === "string" ? raw : "";
}

describe("行内代码闭合", () => {
  it("闭合反引号后不渲染，补一个空格才应用 code mark", () => {
    editor = makeEditor();
    typeText(editor.view, "`code`");

    expect(codeTexts(editor)).toEqual([]);
    expect(editor.state.doc.textContent).toBe("`code`");

    typeText(editor.view, " ");

    expect(codeTexts(editor)).toEqual(["code"]);
    expect(editor.state.doc.textContent).toBe("code");
    expect(markdownOf(editor)).toBe("`code`");
  });

  it("触发的空格不写入文档，需要分隔时再敲一次空格", () => {
    editor = makeEditor();
    typeText(editor.view, "`code` ");

    typeText(editor.view, " ");

    expect(codeTexts(editor)).toEqual(["code"]);
    expect(editor.state.doc.textContent).toBe("code ");
    expect(markdownOf(editor)).toBe("`code` ");
  });

  it("没有补空格时保持字面量（后续正文也留在反引号外）", () => {
    editor = makeEditor();
    typeText(editor.view, "`code`x");

    expect(codeTexts(editor)).toEqual([]);
    expect(editor.state.doc.textContent).toBe("`code`x");
    // 草稿把字面反引号转义，发送 / 重载后仍保持字面量，不会变成行内代码。
    expect(markdownOf(editor)).toBe("\\`code\\`x");
  });

  it("前面已有正文时只替换最后一段反引号", () => {
    editor = makeEditor();
    typeText(editor.view, "foo `code` ");

    expect(codeTexts(editor)).toEqual(["code"]);
    expect(editor.state.doc.textContent).toBe("foo code");
    expect(markdownOf(editor)).toBe("foo `code`");
  });

  it("双反引号不按行内代码渲染（避免把围栏 / 转义误吞）", () => {
    editor = makeEditor();
    typeText(editor.view, "``code` ");

    expect(codeTexts(editor)).toEqual([]);
    expect(editor.state.doc.textContent).toBe("``code` ");
  });

  it("渲染后把光标移回片段末尾，后续输入仍是正文", () => {
    editor = makeEditor();
    typeText(editor.view, "`code` ");
    // 渲染结果："code"，code mark 覆盖 [1, 5)。
    editor.commands.setTextSelection(1);
    editor.commands.setTextSelection(5);

    typeText(editor.view, "x");

    expect(codeTexts(editor)).toEqual(["code"]);
    expect(editor.state.doc.textContent).toBe("codex");
    expect(markdownOf(editor)).toBe("`code`x");
  });

  it("光标落在代码片段内部时继续写代码", () => {
    editor = makeEditor();
    typeText(editor.view, "`code` ");

    // 位置 3 在 “co|de” 中间
    editor.commands.setTextSelection(3);
    typeText(editor.view, "X");

    expect(codeTexts(editor)).toEqual(["coXde"]);
    expect(markdownOf(editor)).toBe("`coXde`");
  });
});
