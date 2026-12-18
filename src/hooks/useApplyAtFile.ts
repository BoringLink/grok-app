/**
 * `@` 面板落刀的接线层（ADR 0003）。
 *
 * 决策（插行内引用 chip / 不可 token 化时回退附件）在
 * `src/lib/composerAtApply.ts`，那里是纯函数、可脱离 React 单测；这里只把
 * workbench 手上的 ref / setter 组合成它的上下文 —— 放成 hook 是为了让
 * AppWorkbench 不再堆一段只做转发的回调（AGENTS 规则 7）。
 */

import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import type { ComposerAtFileEntry } from "@/components/ComposerAtPanel";
import {
  insertComposerRefAtom,
  removeComposerQueryRange,
} from "@/components/composer";
import type { LiveTokenQuery } from "@/hooks/useComposerController";
import type { Attachment } from "@/lib/attachments";
import { applyAtFileToComposer } from "@/lib/composerAtApply";

export type ApplyAtFileDeps = {
  /** `@query` 的当前区间（文档位置）。 */
  liveAtRef: MutableRefObject<LiveTokenQuery>;
  /** 关掉 `@` 面板状态（liveAt / 条目 / softFail）。 */
  clearAtState: () => void;
  /** 编辑器 DOM（命令式插入的入口）。 */
  editorRef: RefObject<HTMLDivElement | null>;
  setAttachments: Dispatch<SetStateAction<Attachment[]>>;
  /** 落刀后把光标交回输入框。 */
  focus: () => void;
};

export function useApplyAtFile(deps: ApplyAtFileDeps): (
  entry: ComposerAtFileEntry,
) => void {
  const {
    liveAtRef,
    clearAtState,
    editorRef,
    setAttachments,
    focus,
  } = deps;
  return useCallback(
    (entry: ComposerAtFileEntry) => {
      applyAtFileToComposer({
        entry,
        live: liveAtRef.current,
        editorEl: () => editorRef.current,
        clearAtState,
        setAttachments,
        insertRefAtom: insertComposerRefAtom,
        removeQueryRange: removeComposerQueryRange,
        focus,
      });
    },
    [
      liveAtRef,
      clearAtState,
      editorRef,
      setAttachments,
      focus,
    ],
  );
}
