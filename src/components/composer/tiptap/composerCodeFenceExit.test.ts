/**
 * @vitest-environment jsdom
 *
 * 回归：代码块里照 Markdown 习惯敲一行闭合围栏再补空格，应当退出代码块。
 *
 * 之前 tiptap 的输入规则在代码块内直接跳过，闭合围栏只会变成代码正文；用户离开
 * 再点回来时光标仍在块内，后续输入全部被吞进代码块。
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

/** 逐字模拟真实键盘输入（输入规则与插件的 handleTextInput 都挂在这里）。 */
function typeText(view: EditorView, text: string): void {
  for (const ch of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (f) =>
      f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)),
    );
    if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
  }
}

function blockTypes(ed: Editor): string[] {
  const names: string[] = [];
  ed.state.doc.forEach((node) => names.push(node.type.name));
  return names;
}

function markdownOf(ed: Editor): string {
  const raw = (ed.storage as { markdown?: { getMarkdown?: () => unknown } })
    .markdown?.getMarkdown?.();
  return typeof raw === "string" ? raw : "";
}

/** 构造一个代码块，内容原样写入（含换行与围栏），光标落在块内容末尾。 */
function seedCodeBlock(ed: Editor, text: string, language: string | null = null): void {
  ed.commands.setContent("");
  ed.commands.insertContent({
    type: "codeBlock",
    attrs: { language },
    content: [{ type: "text", text }],
  });
  let end = 1;
  ed.state.doc.descendants((node, pos) => {
    if (node.type.name === "codeBlock") end = pos + 1 + node.content.size;
  });
  ed.commands.setTextSelection(end);
}

describe("代码块闭合围栏", () => {
  it("块末敲 ``` 再补空格：围栏被吃掉，光标到块后的普通段落", () => {
    editor = makeEditor();
    seedCodeBlock(editor, "const a = 1;\n```", "ts");

    typeText(editor.view, " ");

    expect(blockTypes(editor)).toEqual(["codeBlock", "paragraph"]);
    expect(editor.state.doc.child(0).textContent).toBe("const a = 1;");
    expect(editor.state.selection.$from.parent.type.name).toBe("paragraph");

    typeText(editor.view, "after");
    expect(editor.state.doc.child(1).textContent).toBe("after");
    expect(markdownOf(editor)).toContain("```ts\nconst a = 1;\n```");
    expect(markdownOf(editor)).toContain("after");
  });

  it("块里只有闭合围栏时整块换成普通段落", () => {
    editor = makeEditor();
    seedCodeBlock(editor, "```");
    expect(blockTypes(editor)).toEqual(["codeBlock", "paragraph"]);

    typeText(editor.view, " ");

    expect(blockTypes(editor)).toEqual(["paragraph"]);
    typeText(editor.view, "正文");
    expect(editor.state.doc.textContent).toBe("正文");
  });

  it("~~~ 闭合围栏同样退出", () => {
    editor = makeEditor();
    seedCodeBlock(editor, "echo hi\n~~~");

    typeText(editor.view, " ");

    expect(blockTypes(editor)).toEqual(["codeBlock", "paragraph"]);
    expect(editor.state.doc.child(0).textContent).toBe("echo hi");
  });

  it("围栏后面还有代码时不算闭合，空格留在代码块里", () => {
    editor = makeEditor();
    seedCodeBlock(editor, "```\nabc");

    typeText(editor.view, " ");

    expect(blockTypes(editor)).toEqual(["codeBlock", "paragraph"]);
    expect(editor.state.doc.child(0).textContent).toBe("```\nabc ");
  });

  it("块内普通行补空格不会被误伤", () => {
    editor = makeEditor();
    seedCodeBlock(editor, "const a = 1;");

    typeText(editor.view, " ");

    expect(blockTypes(editor)).toEqual(["codeBlock", "paragraph"]);
    expect(editor.state.doc.child(0).textContent).toBe("const a = 1; ");
  });

  it("既有的 ``` + 空格起代码块行为不变", () => {
    editor = makeEditor();
    typeText(editor.view, "```ts ");

    expect(blockTypes(editor)).toContain("codeBlock");
    expect(editor.state.doc.child(0).attrs.language).toBe("ts");
  });
});
