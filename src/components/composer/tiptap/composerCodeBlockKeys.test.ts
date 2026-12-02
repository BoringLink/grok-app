/**
 * @vitest-environment jsdom
 *
 * 回归：代码块里的 Enter 必须插入换行，而不是触发「发送」。
 *
 * 之前 capture 键盘路由先处理 Enter，代码块内也会直接发送；Shift+Enter 又被
 * HardBreak 当成「退出代码块」，结果多行代码和闭合围栏都敲不出来。
 */
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/react";
import { buildComposerExtensions } from "@/components/composer/tiptap/composerExtensions";
import { insertNewlineInCodeBlock } from "@/components/composer/tiptap/composerCodeBlockKeys";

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

describe("代码块内换行", () => {
  it("光标在 code 节点末尾时插入换行并吃掉 Enter", () => {
    editor = makeEditor();
    editor.commands.insertContent({
      type: "codeBlock",
      attrs: { language: "ts" },
      content: [{ type: "text", text: "const a = 1;" }],
    });
    let end = 1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "codeBlock") end = pos + 1 + node.content.size;
    });
    editor.commands.setTextSelection(end);

    // Act
    const handled = insertNewlineInCodeBlock(editor);

    // Assert
    expect(handled).toBe(true);
    expect(editor.state.doc.firstChild?.textContent).toBe("const a = 1;\n");
  });

  it("跨块选区不拦截，避免把选区内容换成换行", () => {
    editor = makeEditor();
    editor.commands.insertContent({
      type: "codeBlock",
      attrs: { language: null },
      content: [{ type: "text", text: "line1\nline2" }],
    });
    editor.commands.insertContent("x");
    const before = editor.state.doc.textContent;
    // 从代码块内部到后面的段落，形成非折叠选区。
    editor.commands.setTextSelection({ from: 3, to: editor.state.doc.content.size - 1 });

    // Act
    const handled = insertNewlineInCodeBlock(editor);

    // Assert
    expect(handled).toBe(false);
    expect(editor.state.doc.textContent).toBe(before);
  });

  it("光标在普通段落里时不拦截，交给发送路由", () => {
    editor = makeEditor();
    editor.commands.insertContent("正文");
    editor.commands.setTextSelection(1);

    // Act
    const handled = insertNewlineInCodeBlock(editor);

    // Assert
    expect(handled).toBe(false);
    expect(editor.state.doc.textContent).toBe("正文");
  });
});
