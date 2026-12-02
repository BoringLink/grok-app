/**
 * 代码块闭合围栏退出。
 *
 * Markdown 档把代码块画成 ProseMirror 节点，打开围栏（` ``` ` + 空格）会立刻成块，
 * 但节点内部没有「闭合围栏」的位置：用户照着 Markdown 习惯再敲一行 ` ``` ` 只会
 * 变成代码正文。之后无论继续输入还是离开再点回来，光标都还在这个块里，后续文字
 * 全部被吞进代码块。输入规则本身也帮不上忙——tiptap 的 InputRule 在代码块内
 * 直接跳过（`$from.parent.type.spec.code`）。
 *
 * 因此在光标位于代码块**末尾**、当前行恰好是一行闭合围栏时，补一个空格即视为
 * 「闭合」：吃掉这行围栏和空格，在块后放一个普通段落并把光标移过去。与用户
 * 「闭合符号输入后再补一个空格」的手势一致。
 */

import { Extension } from "@tiptap/react";
import { Plugin, TextSelection } from "@tiptap/pm/state";

/** 闭合围栏：最多 3 个前导空格，整行只有 ``` 或 ~~~（至少 3 个）。 */
const CLOSING_FENCE_RE = /^ {0,3}(`{3,}|~{3,})$/;

export const ComposerCodeFenceExit = Extension.create({
  name: "composerCodeFenceExit",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleTextInput(view, from, to, text) {
            // 组合输入期间不碰文档：WebKit 的 applyDOMChange 也会在 composing
            // 时走进这里，删行会破坏 IME 正在组合的内容。
            if (view.composing) return false;
            // 只在代码块末尾补空格时触发；其它位置的空格保持代码正文。
            if (text !== " " || from !== to) return false;
            const { state } = view;
            // 与 handleTextInput 的 from 对齐，不依赖 selection（DOM 变更路径下
            // 二者可能暂时不同步）。
            const $from = state.doc.resolve(from);
            if ($from.parent.type.name !== "codeBlock") return false;
            if ($from.parentOffset !== $from.parent.content.size) return false;

            const before = $from.parent.textBetween(0, $from.parentOffset);
            const lineStart = before.lastIndexOf("\n") + 1;
            const line = before.slice(lineStart);
            if (!CLOSING_FENCE_RE.test(line)) return false;

            const contentStart = $from.start();
            const blockStart = $from.before();
            // 有前一行时连换行一起删，避免代码块末尾留下空行。
            const deleteFrom = lineStart > 0 ? contentStart + lineStart - 1 : contentStart;
            const contentSize = $from.parent.content.size - (from - deleteFrom);

            const tr = state.tr;
            tr.delete(deleteFrom, from);

            if (contentSize === 0) {
              // 块里只有这一行围栏：整个代码块没有存在意义，换成普通段落。
              tr.delete(blockStart, blockStart + 2);
              if (tr.doc.nodeAt(blockStart)) {
                tr.setSelection(TextSelection.near(tr.doc.resolve(blockStart), 1));
              } else {
                tr.insert(blockStart, state.schema.nodes.paragraph.create());
                tr.setSelection(TextSelection.create(tr.doc, blockStart + 1));
              }
            } else {
              const blockEnd = blockStart + contentSize + 2;
              if (tr.doc.nodeAt(blockEnd)) {
                tr.setSelection(TextSelection.near(tr.doc.resolve(blockEnd), 1));
              } else {
                tr.insert(blockEnd, state.schema.nodes.paragraph.create());
                tr.setSelection(TextSelection.create(tr.doc, blockEnd + 1));
              }
            }

            view.dispatch(tr);
            return true;
          },
        },
      }),
    ];
  },
});
