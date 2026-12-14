/**
 * 引用 chip 的图标 path 数据（`file` / `dir` / `url` / `el`）。
 *
 * ProseMirror NodeView 只能用 DOM 构造，取不到 `@tabler/icons-react` 的
 * 组件字符串形式；聊天气泡那侧则用 React 渲染同一份 path。两处共用本模块，
 * 改图标时只改这里（几何与 `FilePathCard` 用的 Tabler 图标一致）。
 */

import type { RefKind } from "./composerRefToken";

export const REF_ICON_PATHS: Record<RefKind, string[]> = {
  file: [
    "M14 3v4a1 1 0 0 0 1 1h4",
    "M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2z",
    "M9 9l1 0",
    "M9 13l6 0",
    "M9 17l6 0",
  ],
  dir: [
    "M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2",
  ],
  url: [
    "M12 6h-6a2 2 0 0 0 -2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-6",
    "M11 13l9 -9",
    "M15 4h5v5",
  ],
  // 页面元素：网格 + 十字线，与文件 / 目录 / 链接区分开。
  el: ["M4 7h16", "M4 12h16", "M4 17h16", "M8 4v16", "M16 4v16"],
};

/** 图标 SVG 字符串（TipTap NodeView 用；React 侧用 `RefChipIcon`）。 */
export function refIconSvg(kind: RefKind): string {
  const paths = REF_ICON_PATHS[kind]
    .map((d) => `<path d="${d}"/>`)
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}
