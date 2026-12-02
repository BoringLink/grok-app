/**
 * 行内代码 mark：闭合反引号 + 空格才渲染。
 *
 * 内置 `Code` 扩展在敲下闭合反引号的那一下就把 `` `code` `` 变成 code mark；
 * 这里改成等用户再补一个空格：输入规则匹配「`code` + 空格」，把字面量换成带
 * mark 的 `code`，再把这个空格原样放回 mark 之后（空格不属于代码）。
 *
 * 本次同时把右边界设为 `inclusive: false`：渲染后光标停在片段末尾（离开再点
 * 回来）时，后续输入仍回到正文，不会继续吞进行内代码。
 */
import { InputRule } from "@tiptap/react";
import Code from "@tiptap/extension-code";
import { TextSelection } from "@tiptap/pm/state";

/** 闭合反引号后紧跟一个空格；内容不跨行。 */
const CLOSING_SPACE_RE = /`([^`\n]+)` $/;

export const ComposerInlineCode = Code.extend({
  inclusive: false,

  addInputRules() {
    return [
      new InputRule({
        find: (text) => {
          if (!text.endsWith(" ")) return null;
          const match = CLOSING_SPACE_RE.exec(text);
          if (!match) return null;
          // 前面紧跟反引号时是围栏/多个反引号，不按行内代码处理。
          if (match.index > 0 && text[match.index - 1] === "`") return null;
          return {
            index: match.index,
            text: match[0],
            replaceWith: match[1],
          };
        },
        handler: ({ state, range, match }) => {
          // `match[1]` 来自 finder 的 `replaceWith`（tiptap 会把它 push 到 match）。
          const code = match[1];
          const tr = state.tr;
          const mark = state.schema.marks.code.create();
          tr.replaceWith(range.from, range.to, state.schema.text(code, [mark]));
          // 触发的空格还没进文档，规则命中后要补回去并落在 mark 之外。
          tr.insertText(" ", range.from + code.length);
          tr.setSelection(
            TextSelection.create(tr.doc, range.from + code.length + 1),
          );
        },
      }),
    ];
  },
});
