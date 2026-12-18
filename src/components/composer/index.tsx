/**
 * composer 输入框编辑器的公开入口：Markdown 编辑器（`./tiptap/`）是唯一实现。
 *
 * 消费方（挂载薄岛、send 钩子、workbench）只依赖本模块，不直接引用实现文件。
 */

export {
  ComposerEditor,
  insertComposerRefAtom,
  ownsComposerDom,
  removeComposerQueryRange,
  requestComposerStoredCaret,
  resizeComposerInput,
  serializeDom,
  type ComposerEditorProps,
} from "./tiptap/ComposerEditorTiptap";
