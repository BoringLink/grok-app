/**
 * `@` 面板选中一项后的落刀（ADR 0003）。
 *
 * 放在这里而不是留在 `AppWorkbench`：AGENTS 规则 7 要求 AppWorkbench 只减不增，
 * 且这段逻辑纯粹是「附件 + 编辑器」能力的组合，抽出来可以脱离 React 单测。
 *
 * 把 `[from, to)` 换成行内引用 chip（文档位置坐标）；路径不可 token 化时退回附件，
 * 但仍然要删掉 `@query`，否则它会以字面文本留在输入框里。
 */

import type { Attachment } from "@/lib/attachments";
import { mergeAttachments } from "@/lib/attachments";
import {
  isTokenizableRefValue,
  type RefKind,
} from "@/lib/composerRefToken";

/** `@` 面板的一个候选项（与 `ComposerAtPanel` 的条目形状一致）。 */
export type AtFileEntry = {
  path: string;
  name?: string;
  isDir?: boolean;
};

/** `@query` 的当前区间（文档位置）。 */
export type AtQueryRange = {
  present: boolean;
  start: number;
  end: number;
};

/** 落刀所需的外部能力：全部由调用方注入，便于单测与保持 AppWorkbench 不膨胀。 */
export type ApplyAtFileContext = {
  entry: AtFileEntry;
  live: AtQueryRange;
  /** 取当前编辑器 DOM（命令式插入的入口）。 */
  editorEl: () => HTMLElement | null;
  /** 关掉 `@` 面板状态（liveAt / 条目 / softFail）。 */
  clearAtState: () => void;
  setAttachments: (
    next: (prev: Attachment[]) => Attachment[],
  ) => void;
  /** 把区间换成引用 chip / 删掉区间。 */
  insertRefAtom: (
    el: HTMLElement | null,
    insert: {
      from: number | null;
      to: number | null;
      kind: RefKind;
      value: string;
    },
  ) => boolean;
  removeQueryRange: (
    el: HTMLElement | null,
    range: { from: number; to: number },
  ) => boolean;
  focus: () => void;
};

/** 附件条目（文件名与附件卡片显示名一致）。 */
export function attachmentEntryOf(entry: AtFileEntry): Attachment {
  return {
    path: entry.path,
    name: entry.name || entry.path.split(/[/\\]/).pop() || entry.path,
    isDir: !!entry.isDir,
  };
}

export function applyAtFileToComposer(ctx: ApplyAtFileContext): void {
  const { entry, live } = ctx;
  const range = live.present ? { from: live.start, to: live.end } : null;
  ctx.clearAtState();

  if (!isTokenizableRefValue(entry.path)) {
    if (range) ctx.removeQueryRange(ctx.editorEl(), range);
    ctx.setAttachments((prev) => mergeAttachments(prev, [attachmentEntryOf(entry)]));
    ctx.focus();
    return;
  }
  const kind: RefKind = entry.isDir ? "dir" : "file";
  ctx.insertRefAtom(ctx.editorEl(), {
    from: range?.from ?? null,
    to: range?.to ?? null,
    kind,
    value: entry.path,
  });
}
