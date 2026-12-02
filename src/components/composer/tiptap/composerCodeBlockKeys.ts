/**
 * 代码块内的换行手势。
 *
 * 应用默认把 Enter 绑成「发送」；但代码块里 Enter 必须插入换行，否则多行代码
 * 写不出来，闭合围栏也没有落点。Shift+Enter 在代码块里会被 HardBreak 当成
 * 「退出代码块」，同样不能用来换行。因此输入框的 capture 键盘路由在发送前先问
 * 这里：光标在 code 节点里时插入 `\n` 并拦下事件。
 */

import type { Editor } from "@tiptap/react";

/** 光标在代码块里时插入换行；返回 false 表示不在代码块，交给调用方继续路由。 */
export function insertNewlineInCodeBlock(editor: Editor): boolean {
  if (editor.isDestroyed) return false;
  const { state } = editor;
  // 与 ProseMirror 的 newlineInCode 一致：只处理折叠光标，避免把跨块选区
  // 替换成一个换行、静默吃掉后面的内容。
  if (!state.selection.empty) return false;
  if (!state.selection.$from.parent.type.spec.code) return false;
  editor.view.dispatch(state.tr.insertText("\n"));
  return true;
}
