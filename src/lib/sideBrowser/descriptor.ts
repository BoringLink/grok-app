/**
 * 浏览器元素描述符的**纯**读写：校验 + chip token 的编码 / 解码。
 *
 * 三个消费方共用，且都不该被 composer 草稿 store 牵连：
 * `draftDoc`（解析存储态）、`elementChip`（写进草稿）、聊天气泡（渲染已发送的 chip）。
 *
 * 规格见 `docs/llm-wiki/side-browser.md` §6。
 */

import { escapeRefValue, unescapeRefValue } from "@/lib/composerRefToken";
import type { BrowserElementDescriptor } from "./types";

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * 存储态里的负载是否是一个可用的 v1 描述符。
 *
 * 手改过的草稿 / 历史消息可能带任意 JSON，解析端必须拒绝而不是抛错 ——
 * 拒绝后 token 会降级成普通文本。
 */
export function isBrowserElementDescriptor(
  value: unknown,
): value is BrowserElementDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const d = value as Record<string, unknown>;
  if (d.v !== 1) return false;
  if (typeof d.componentName !== "string" || d.componentName.length === 0) {
    return false;
  }
  if (typeof d.tag !== "string" || typeof d.cssPath !== "string") return false;
  if (typeof d.url !== "string" || !isFiniteNumber(d.dpr)) return false;
  const rect = d.rect as Record<string, unknown> | null | undefined;
  if (!rect || typeof rect !== "object") return false;
  if (
    !isFiniteNumber(rect.x) ||
    !isFiniteNumber(rect.y) ||
    !isFiniteNumber(rect.w) ||
    !isFiniteNumber(rect.h)
  ) {
    return false;
  }
  if (
    d.classes !== undefined &&
    (!Array.isArray(d.classes) ||
      !d.classes.every((item) => typeof item === "string"))
  ) {
    return false;
  }
  return true;
}

/** 存储态 token：`[[el:<escapeRefValue(JSON)>]]`。 */
export function browserElementToken(
  descriptor: BrowserElementDescriptor,
): string {
  return `[[el:${escapeRefValue(JSON.stringify(descriptor))}]]`;
}

/**
 * token → 描述符；负载不是 v1 描述符时返回 `null`（调用方降级成纯文本）。
 *
 * 入参既可能是完整 token（内层仍是转义态），也可能是 `draftDoc` 解析出的
 * 段落值（已解转义）。两种形态都认，且**只解一次**——重复解转义会把负载里
 * 字面量的 `%5D` / `%25` 还原成 `]` / `%`，往返就不对称了。
 */
export function parseBrowserElementToken(
  value: string,
): BrowserElementDescriptor | null {
  const raw =
    value.startsWith("[[el:") && value.endsWith("]]")
      ? unescapeRefValue(value.slice(5, -2))
      : value;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isBrowserElementDescriptor(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
