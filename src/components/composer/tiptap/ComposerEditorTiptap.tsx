/**
 * TipTap (ProseMirror) composer editor — inline Markdown WYSIWYG.
 *
 * 数据边界：文档态为 ProseMirror 模型；draft / 发送给 CLI 的始终是
 * Markdown 源码（tiptap-markdown 序列化），`[[skill:name]]` /
 * `[[plugin:name]]` token 以原子节点渲染、原样序列化，旧会话数据可直接编辑。
 *
 * IME（中文输入）由 ProseMirror 原生处理，不再需要自研 composition /
 * ZWSP 光标垫片逻辑；slash 调色板范围换算到 Markdown 源码坐标后上报。
 */

import {
  memo,
  useCallback,
  useEffect,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  type Ref,
} from "react";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { buildComposerExtensions } from "@/components/composer/tiptap/composerExtensions";
import { insertNewlineInCodeBlock } from "@/components/composer/tiptap/composerCodeBlockKeys";
import { composerCaretScrollDelta } from "@/components/ComposerEditor";
import { matchPastedUrl } from "@/lib/composerRefToken";
import {
  clipboardLooksLikeMedia,
  clipboardLooksLikeOsFiles,
  clipboardPlainText,
  collectFilesFromDataTransfer,
  isFileUrlOnlyText,
  readClipboardMediaFiles,
} from "@/lib/clipboardPaste";
import {
  installComposerControlHeldTracking,
} from "@/lib/composerSendKey";
import {
  detectSlashRangeOnStored,
} from "@/lib/draftDoc";
import { detectAppPlatform } from "@/lib/appPlatform";
import {
  hugePlainTextFileName,
  hugePlainTextToFile,
  shouldSpillHugePlainText,
} from "@/lib/longAssistantSpill";
import {
  docPosForEditorTextOffset,
  editorTextBeforePos,
  editorTextOffsetForDocPos,
  locateSlashRangeInMarkdown,
  markdownOffsetForDocPos,
  normalizeSerializedMarkdown,
} from "@/lib/composerMarkdown";
import {
  queryRangeBeforeCaret,
  type ComposerQueryRange,
} from "@/lib/composerQuery";
import {
  insertRefAtomInto,
  removeRangeInto,
  type ComposerRefInsert,
} from "@/components/composer/tiptap/composerRefInsert";

const COMPOSER_LINE_PX = 22;
const COMPOSER_MAX_LINES = 10;

/**
 * 编辑器 DOM → Editor 实例注册表（serializeDom / caret 换算入口）。
 *
 * 挂在 `globalThis` 上而不是模块作用域：Vite HMR 会重新执行本模块，模块级
 * WeakMap 会变成空表，而挂载中的编辑器不会重建——发送 / 回退时就会认不出它，
 * 退化成 textContent（丢 Markdown 记号与防御性转义）。键名带命名空间避免冲突。
 */
type ComposerRegistryHost = typeof globalThis & {
  __grokComposerEditorRegistry?: WeakMap<HTMLElement, Editor>;
};
const composerRegistryHost = globalThis as ComposerRegistryHost;
const editorsByDom =
  composerRegistryHost.__grokComposerEditorRegistry ??
  (composerRegistryHost.__grokComposerEditorRegistry = new WeakMap<
    HTMLElement,
    Editor
  >());

/**
 * tiptap-markdown 在运行时往 `storage.markdown` 上挂 `getMarkdown`，而 tiptap 把
 * `storage` 类型成空的。这里按需收窄到我们真正要读的那一格 —— 不用 `any`，
 * 也不关类型检查规则。
 */
type MarkdownStorage = {
  markdown?: {
    getMarkdown?: () => unknown;
    serializer?: { serialize?: (node: ProseMirrorNode) => string };
  };
};

function readMarkdown(editor: { storage: unknown }): string {
  try {
    const md = (editor.storage as MarkdownStorage | undefined)?.markdown?.getMarkdown?.();
    return typeof md === "string" ? md : "";
  } catch {
    return "";
  }
}

function serializeMarkdownNode(
  editor: { storage: unknown },
  node: ProseMirrorNode,
): string | null {
  try {
    const raw = (editor.storage as MarkdownStorage | undefined)?.markdown?.serializer?.serialize?.(
      node,
    );
    return typeof raw === "string" ? raw : null;
  } catch {
    return null;
  }
}

function normalizedMarkdown(editor: Editor): string {
  return normalizeSerializedMarkdown(readMarkdown(editor));
}

/**
 * After an external draft mutation (skill chip insert, history, …) place the
 * caret at this stored offset on the next value projection. `'end'` = after
 * all content. Cleared once consumed.
 */
let pendingStoredCaret: number | "end" | null = null;

/** Request caret placement after the next `value`-driven re-render. */
export function requestComposerStoredCaret(at: number | "end") {
  pendingStoredCaret = at;
}

function takePendingStoredCaret(): number | "end" | null {
  const p = pendingStoredCaret;
  pendingStoredCaret = null;
  return p;
}

/**
 * Contenteditable → stored draft (Markdown source + tokens).
 *
 * `el` must be the live TipTap editor DOM. Throws when the instance is gone:
 * callers (send / queue) keep `getDraft()` then. Falling back to `textContent`
 * would silently drop Markdown marks and defensive escapes, turning literal
 * `#` / `-` into headings and lists on the next render.
 */
export function serializeDom(el: HTMLElement): string {
  const editor = editorsByDom.get(el);
  if (!editor || editor.isDestroyed) {
    throw new Error("composer editor is not mounted");
  }
  return normalizedMarkdown(editor);
}

/**
 * Caret offset in the stored Markdown draft (voice dictation).
 * Editor-text length drops `**` and other marks, so it cannot index the draft.
 */
export function getComposerCaretOffset(
  el: HTMLElement | null | undefined,
): number | null {
  const editor = el ? editorsByDom.get(el) : undefined;
  if (!editor || editor.isDestroyed) return null;
  const { from } = editor.state.selection;
  try {
    return markdownOffsetForDocPos(editor.state.doc, from, (node) => {
      const raw = serializeMarkdownNode(editor, node);
      if (raw == null) throw new Error("markdown serializer missing");
      return raw;
    });
  } catch {
    return editorTextOffsetForDocPos(editor.state.doc, from);
  }
}

/**
 * 这个 DOM 节点是否由本套（TipTap）编辑器托管。
 *
 * 分发器据此把「按 DOM 元素寻址」的命令式 API 路由到正确的那一套 —— 上游那份
 * 编辑器是无注册表的（函数直接读 DOM），所以只需要判断「是不是我们的」。
 */
export function ownsComposerDom(el: HTMLElement | null | undefined): boolean {
  if (!el) return false;
  const editor = editorsByDom.get(el);
  return !!editor && !editor.isDestroyed;
}

/**
 * 在 `[from, to)` 处插入引用 chip（命令式 API，供 `@` 面板调用）。
 * 返回值表示是否找到了编辑器；区间失效时内部退回当前选区。
 */
export function insertComposerRefAtom(
  el: HTMLElement | null | undefined,
  insert: ComposerRefInsert,
): boolean {
  const editor = el ? editorsByDom.get(el) : undefined;
  if (!editor || editor.isDestroyed) return false;
  const ok = insertRefAtomInto(editor, insert);
  // 用原生 focus 而非 commands.focus()：后者会把选区塌到末尾，丢掉刚设好的落点。
  if (ok) editor.view.focus();
  return ok;
}

/** 删除文档里的 `[from, to)`（回退附件时清掉 `@query` 那段）。 */
export function removeComposerQueryRange(
  el: HTMLElement | null | undefined,
  range: { from: number; to: number },
): boolean {
  const editor = el ? editorsByDom.get(el) : undefined;
  if (!editor || editor.isDestroyed) return false;
  return removeRangeInto(editor, range.from, range.to);
}

/**
 * 每次文档变更时的光标滚动决策输入。
 *
 * `rect` 惰性取值：必须在容器高度调整之后调用（与 `getBoundingClientRect`
 * 同一布局帧），否则差值计算会使用过期几何。
 */
export type ComposerCaretSource = {
  /** 光标视口几何；取不到（如 IME 组合态）时返回 null。 */
  rect: () => { top: number; bottom: number } | null;
  /** 光标是否塌缩且位于文档末尾。末尾输入保留原子钉底，防 WebKit 幽灵光标。 */
  atEnd: boolean;
};

/**
 * 溢出时把光标滚回滚动视口。
 *
 * 仅当光标塌缩在文档末尾时才原子钉底（`scrollTop = max`）；其余情况做最小
 * 滚动让光标可见。禁止无条件钉底——长文本（如代码块）填满上限后，在上方
 * 修改时任何输入都会把视窗瞬间拽到最底部，而光标仍留在编辑处。
 */
export function scrollComposerCaretAfterResize(
  el: HTMLElement,
  caret: ComposerCaretSource | undefined,
): void {
  if (el.scrollHeight <= el.clientHeight + 1) return;
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);

  if (caret?.atEnd) {
    if (el.scrollTop !== maxScroll) el.scrollTop = maxScroll;
    return;
  }

  const caretRect = caret?.rect();
  // 光标几何未知时不滚动：把视窗拽到底部比不滚动更有破坏性。
  if (!caretRect) return;

  const box = el.getBoundingClientRect();
  const delta = composerCaretScrollDelta(caretRect, box);
  if (delta === 0) return;
  el.scrollTop = Math.max(0, Math.min(maxScroll, el.scrollTop + delta));
}

/**
 * Keep the contenteditable caret inside the editor scrollport and auto-grow
 * the input up to max lines (same constraints as the previous editor).
 *
 * `caret` 缺省（非输入路径的旧调用）时不做光标跟随，只调整高度。
 */
export function resizeComposerInput(
  el: HTMLElement,
  caret?: ComposerCaretSource,
): void {
  const min = COMPOSER_LINE_PX;
  const max = COMPOSER_LINE_PX * COMPOSER_MAX_LINES;
  const prevScrollTop = el.scrollTop;
  const clientH = el.clientHeight;
  const scrollH = el.scrollHeight;

  if (scrollH > clientH + 1 && clientH < max - 1) {
    const nextH = Math.min(Math.max(scrollH, min), max);
    el.style.height = `${nextH}px`;
    if (scrollH > nextH) scrollComposerCaretAfterResize(el, caret);
    return;
  }
  if (clientH >= max - 1 && scrollH > clientH + 1) {
    el.style.height = `${max}px`;
    scrollComposerCaretAfterResize(el, caret);
    return;
  }
  el.style.height = "auto";
  const contentH = el.scrollHeight;
  const nextH = Math.min(Math.max(contentH, min), max);
  el.style.height = `${nextH}px`;
  if (contentH > nextH) el.scrollTop = prevScrollTop;
}

export type ComposerEditorProps = {
  value: string;
  onChange: (stored: string) => void;
  disabled?: boolean;
  placeholder?: string;
  /** Accessible name for the contenteditable (screen readers). */
  "aria-label"?: string;
  className?: string;
  /** Browser spellcheck on the editable root. Default false. */
  spellCheck?: boolean;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
  onContextMenu?: (e: MouseEvent<HTMLDivElement>) => void;
  onSlashQueryChange?: (
    q: { start: number; query: string; end: number } | null,
  ) => void;
  /** 光标前的 `@query` 区间（**文档位置**，ADR 0003）；无触发时为 null。 */
  onAtQueryChange?: (q: ComposerQueryRange | null) => void;
  editorRef?: Ref<HTMLDivElement | null>;
  onPasteFiles?: (files: File[]) => void;
  /**
   * When the paste event looks like media but has no File objects (and async
   * Clipboard API also fails), parent should try native OS clipboard.
   * `expectMedia: true` → show a failure toast if nothing was attached.
   */
  onPasteMediaFallback?: (opts?: {
    expectMedia?: boolean;
  }) => void | Promise<void>;
};

export const ComposerEditor = memo(function ComposerEditor({
  value,
  onChange,
  disabled,
  placeholder,
  "aria-label": ariaLabel,
  className,
  spellCheck,
  onKeyDown,
  onContextMenu,
  onSlashQueryChange,
  onAtQueryChange,
  editorRef,
  onPasteFiles,
  onPasteMediaFallback,
}: ComposerEditorProps) {
  const lastEmitted = useRef(value);
  // 回调经 ref 转发，避免 useEditor / 监听器闭包依赖 props 身份。
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSlashRef = useRef(onSlashQueryChange);
  onSlashRef.current = onSlashQueryChange;
  const onAtRef = useRef(onAtQueryChange);
  onAtRef.current = onAtQueryChange;
  const onKeyDownRef = useRef(onKeyDown);
  onKeyDownRef.current = onKeyDown;
  const pasteProps = useRef({ onPasteFiles, onPasteMediaFallback });
  pasteProps.current = { onPasteFiles, onPasteMediaFallback };

  /** 每次文档变更后统一做：序列化上报 + slash 检测 + 高度自适应。 */
  const emitSlash = useCallback((ed: Editor) => {
    const report = onSlashRef.current;
    if (!report) return;
    // 代码块里的 `/` 是字面量，不能拉起指令面板（否则 Enter 选菜单与换行冲突）。
    if (ed.state.selection.$from.parent.type.spec.code) {
      report(null);
      return;
    }
    // caret 前缀用编辑器文本空间（token 等长），/query 再定位回 Markdown 坐标。
    const prefix = editorTextBeforePos(ed.state.doc, ed.state.selection.from);
    const detected = detectSlashRangeOnStored(prefix);
    if (!detected) {
      report(null);
      return;
    }
    const md = normalizedMarkdown(ed);
    // 只在光标前的 Markdown 里找，避免全文里更靠后的同名 /query 被换掉。
    let caret = md.length;
    try {
      caret = markdownOffsetForDocPos(
        ed.state.doc,
        ed.state.selection.from,
        (node) => {
          const raw = serializeMarkdownNode(ed, node);
          if (raw == null) throw new Error("markdown serializer missing");
          return raw;
        },
      );
    } catch {
      caret = md.length;
    }
    const range = locateSlashRangeInMarkdown(md, detected.query, caret);
    if (!range) {
      report(null);
      return;
    }
    report({
      start: range.start,
      query: detected.query,
      end: range.end,
    });
  }, []);

  /** `@` 查询：读文档位置，不再走 DOM walk。 */
  const emitAt = useCallback((ed: Editor) => {
    const report = onAtRef.current;
    if (!report) return;
    // `@` 引用同样不属于代码块正文。
    if (ed.state.selection.$from.parent.type.spec.code) {
      report(null);
      return;
    }
    report(
      queryRangeBeforeCaret(ed.state.doc, ed.state.selection.from, "@"),
    );
  }, []);

  /** 文档变更：序列化上报 + slash 检测 + `@` 检测 + 高度自适应。 */
  const syncFromEditor = useCallback(
    (ed: Editor) => {
      const md = normalizedMarkdown(ed);
      if (md !== lastEmitted.current) {
        lastEmitted.current = md;
        onChangeRef.current(md);
      }
      emitSlash(ed);
      emitAt(ed);
      // 光标塌缩在文档末尾时保留钉底（输入跟随）；其余位置做最小滚动，
      // 避免长文本里在上方修改时视窗被拽到最底部。
      const sel = ed.state.selection;
      resizeComposerInput(ed.view.dom, {
        atEnd: sel.empty && sel.to >= ed.state.doc.content.size,
        rect: () => {
          try {
            const coords = ed.view.coordsAtPos(sel.head);
            return { top: coords.top, bottom: coords.bottom };
          } catch {
            // 位置已失效（如组合输入期间文档被替换）→ 视作几何未知。
            return null;
          }
        },
      });
    },
    [emitSlash, emitAt],
  );

  const placePendingCaret = useCallback((ed: Editor) => {
    const pending = takePendingStoredCaret();
    if (pending == null) return;
    const size = ed.state.doc.content.size;
    const pos =
      pending === "end"
        ? size
        : docPosForEditorTextOffset(ed.state.doc, pending);
    // 用 `focus` 而非 `setTextSelection`：外部的 focus（尤其是把选区塌到末尾的那种）
    // 会把光标从落点挤走，这里让落点自己负责聚焦与 DOM 选区同步。
    ed.commands.focus(Math.max(0, Math.min(pos, size)), {
      scrollIntoView: false,
    });
  }, []);

  const createdEditor = useEditor({
    immediatelyRender: false,
    extensions: buildComposerExtensions({
      placeholder: placeholder ?? "",
      plainTextPaste: {
        spillPlainText: (file) => pasteProps.current.onPasteFiles?.([file]),
      },
    }),
    content: value,
    editable: !disabled,
    editorProps: {
      attributes: {
        class: className ?? "composer__input",
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": ariaLabel ?? "",
        "aria-placeholder": placeholder ?? "",
        "data-placeholder": placeholder ?? "",
        spellcheck: spellCheck ? "true" : "false",
      },
      handleKeyDown: (_view, event) => {
        // 父级键盘路由（capture 阶段）已优先处理；被 preventDefault 的键
        // （Enter 发送、菜单导航等）不再进入 ProseMirror 默认行为。
        if (event.defaultPrevented) return true;
        return false;
      },
      handlePaste: (view, event) => {
        const cd = event.clipboardData;
        const { onPasteFiles: pasteFiles, onPasteMediaFallback: mediaFallback } =
          pasteProps.current;
        const files = collectFilesFromDataTransfer(cd);
        const plain = clipboardPlainText(cd);

        if ((files.length || clipboardLooksLikeOsFiles(cd)) && pasteFiles) {
          event.preventDefault();
          // Explorer/Finder copy: File blobs are often unreadable; parent
          // prefers native clipboard paths over arrayBuffer.
          pasteFiles(files);
          return true;
        }
        if (pasteFiles && clipboardLooksLikeMedia(cd)) {
          event.preventDefault();
          void (async () => {
            try {
              const asyncFiles = await readClipboardMediaFiles();
              if (asyncFiles.length) {
                pasteFiles(asyncFiles);
                return;
              }
              await mediaFallback?.({ expectMedia: true });
            } catch {
              await mediaFallback?.({ expectMedia: false });
            }
          })();
          return true;
        }
        if (!plain && pasteFiles && mediaFallback) {
          // Empty-looking paste on Mac can still be a pure bitmap clipboard.
          event.preventDefault();
          void (async () => {
            try {
              const asyncFiles = await readClipboardMediaFiles();
              if (asyncFiles.length) pasteFiles(asyncFiles);
              else await mediaFallback({ expectMedia: false });
            } catch {
              /* soft try — no toast when clipboard has no image */
            }
          })();
          return true;
        }
        // Windows: a huge clipboard insert freezes the editor + draft store.
        // Attach as .txt instead — same path as image/file paste.
        if (
          pasteFiles &&
          shouldSpillHugePlainText(plain.length, detectAppPlatform())
        ) {
          event.preventDefault();
          pasteFiles([
            hugePlainTextToFile(plain, hugePlainTextFileName(plain)),
          ]);
          return true;
        }
        if (plain && files.length && isFileUrlOnlyText(plain)) {
          event.preventDefault();
          view.dispatch(
            view.state.tr.insertText(plain, view.state.selection.from),
          );
          return true;
        }
        // 粘贴一整条 http(s) 链接 → 直接成为内联 URL chip。
        // 只在整段内容就是一个链接时成立；含空白的普通文本照旧走 Markdown。
        const pastedUrl = plain ? matchPastedUrl(plain) : null;
        if (pastedUrl) {
          event.preventDefault();
          view.dispatch(
            view.state.tr.replaceSelectionWith(
              view.state.schema.nodes.refToken.create({
                kind: "url",
                value: pastedUrl,
              }),
            ),
          );
          return true;
        }
        // 其余交给 tiptap-markdown：粘贴的 Markdown 直接解析为 WYSIWYG。
        return false;
      },
    },
    onUpdate: ({ editor: ed }) => {
      syncFromEditor(ed);
    },
    onSelectionUpdate: ({ editor: ed }) => {
      emitSlash(ed);
      emitAt(ed);
    },
  });

  // Editor DOM 就绪后对齐外部 editorRef（AppWorkbench 的 focus / resize 入口）。
  useEffect(() => {
    const dom = createdEditor && !createdEditor.isDestroyed
      ? (createdEditor.view.dom as HTMLDivElement)
      : null;
    if (dom) editorsByDom.set(dom, createdEditor!);
    if (typeof editorRef === "function") editorRef(dom);
    else if (editorRef && "current" in editorRef) {
      (editorRef as { current: HTMLDivElement | null }).current = dom;
    }
    return () => {
      if (dom) editorsByDom.delete(dom);
      if (typeof editorRef === "function") editorRef(null);
      else if (editorRef && "current" in editorRef) {
        (editorRef as { current: HTMLDivElement | null }).current = null;
      }
    };
  }, [createdEditor, editorRef]);

  // Mac WKWebView often drops `ctrlKey` on Control+Return; remember Control itself.
  useEffect(() => installComposerControlHeldTracking(), []);

  useEffect(() => {
    if (!createdEditor || createdEditor.isDestroyed) return;
    createdEditor.setEditable(!disabled);
  }, [createdEditor, disabled]);

  // Placeholder 文案随会话状态切换（goalMode 等）：直接更新扩展 options。
  useEffect(() => {
    if (!createdEditor || createdEditor.isDestroyed) return;
    const ext = createdEditor.extensionManager.extensions.find(
      (e) => e.name === "placeholder",
    );
    if (ext) ext.options.placeholder = placeholder ?? "";
  }, [createdEditor, placeholder]);

  // 外部 draft 变更（skill 插入、历史回填、清空）→ 反解析重建文档。
  useEffect(() => {
    if (!createdEditor || createdEditor.isDestroyed) return;
    if (value === lastEmitted.current) {
      placePendingCaret(createdEditor);
      return;
    }
    createdEditor.commands.setContent(value, { emitUpdate: false });
    lastEmitted.current = value;
    placePendingCaret(createdEditor);
    resizeComposerInput(createdEditor.view.dom);
    // 重解析后必须重算 `@` 区间：消费方存的是**文档位置**，旧位置在新文档上
    // 可能仍落在界内却指向别的正文，此时插入会删掉无关内容。
    emitAt(createdEditor);
  }, [value, createdEditor, placePendingCaret, emitAt]);

  // 粘贴文件兜底：React onPaste 覆盖 handlePaste 未拦截的场景（无文件负载）。
  const onPasteFallback = useCallback((e: ClipboardEvent<HTMLDivElement>) => {
    const cd =
      e.clipboardData ??
      (e.nativeEvent as globalThis.ClipboardEvent | undefined)?.clipboardData ??
      null;
    const files = collectFilesFromDataTransfer(cd);
    if (!files.length || !pasteProps.current.onPasteFiles) return;
    e.preventDefault();
    pasteProps.current.onPasteFiles(files);
  }, []);

  const onKeyDownCapture = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      // IME 组合期间不下发键盘路由（与旧编辑器一致，229/isComposing）。
      const ne = e.nativeEvent;
      if (ne.isComposing || ne.keyCode === 229) return;
      // WKWebView 上部分 IME 的 Enter keydown 会漏报 isComposing；组合态直接
      // 交回 ProseMirror，不抢成换行 / 发送。
      if (createdEditor?.view.composing) return;
      // 代码块内换行优先于「Enter 发送」：否则多行代码无法输入，闭合围栏也永远
      // 敲不出来（Shift+Enter 会被 HardBreak 当成「退出代码块」）。
      const ed = createdEditor;
      if (
        ed &&
        e.key === "Enter" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        insertNewlineInCodeBlock(ed)
      ) {
        e.preventDefault();
        return;
      }
      onKeyDownRef.current?.(e);
    },
    [createdEditor],
  );

  return (
    <div className="composer-editor-wrap">
      <EditorContent
        editor={createdEditor}
        className="composer-editor-tiptap"
        onKeyDownCapture={onKeyDownCapture}
        onPaste={onPasteFallback}
        onContextMenu={onContextMenu}
      />
    </div>
  );
});
