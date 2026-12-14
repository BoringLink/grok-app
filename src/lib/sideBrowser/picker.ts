import type { BrowserElementDescriptor, RuntimeResult } from "./types";
import { isBrowserElementDescriptor } from "./descriptor";

export function decodeSideBrowserResult(raw: unknown): unknown {
  let value = raw;
  for (let attempt = 0; attempt < 3 && typeof value === "string"; attempt += 1) {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

export function parseBrowserElementDescriptor(
  raw: unknown,
): BrowserElementDescriptor | null {
  const value = decodeSideBrowserResult(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const selection = "selection" in record ? record.selection : value;
  return isBrowserElementDescriptor(selection) ? selection : null;
}

export function browserPickerIsEnabled(raw: unknown): boolean | null {
  const value = decodeSideBrowserResult(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const enabled = (value as Record<string, unknown>).enabled;
  return typeof enabled === "boolean" ? enabled : null;
}

export function runtimeError(raw: unknown): string | null {
  const value = decodeSideBrowserResult(raw) as RuntimeResult | null;
  return value && value.ok === false ? value.error : null;
}

export function browserElementSize(element: BrowserElementDescriptor): string {
  return `${Math.round(element.rect.w)} × ${Math.round(element.rect.h)}`;
}

export function clearCookiesNotice(
  cleared: boolean,
  text: (
    key: "side.browser.cookiesCleared" | "side.browser.cookiesFailed",
  ) => string,
): string {
  return text(
    cleared ? "side.browser.cookiesCleared" : "side.browser.cookiesFailed",
  );
}
