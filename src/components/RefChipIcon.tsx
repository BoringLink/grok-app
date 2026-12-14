/**
 * 引用 chip 的图标（React 侧）。
 *
 * 与 TipTap NodeView 用的 `refIconSvg` 共用 `REF_ICON_PATHS`，保证同一条引用
 * 在输入框里与发送后的气泡里长得一样。
 */

import { REF_ICON_PATHS } from "@/lib/composerRefIcon";
import type { RefKind } from "@/lib/composerRefToken";

export function RefChipIcon({ kind }: { kind: RefKind }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {REF_ICON_PATHS[kind].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
