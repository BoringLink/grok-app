import { describe, expect, it } from "vitest";
import {
  browserElementSize,
  browserPickerIsEnabled,
  clearCookiesNotice,
  decodeSideBrowserResult,
  parseBrowserElementDescriptor,
  runtimeError,
} from "./picker";

const descriptor = {
  v: 1 as const,
  componentName: "Card",
  tag: "div",
  cssPath: "main > div",
  rect: { x: 1, y: 2, w: 100, h: 40 },
  dpr: 2,
  url: "https://example.com",
};

describe("side browser picker payloads", () => {
  it("decodes nested runtime JSON and validates element descriptors", () => {
    const raw = JSON.stringify(
      JSON.stringify({ ok: true, enabled: true, selection: descriptor }),
    );
    expect(parseBrowserElementDescriptor(raw)).toEqual(descriptor);
    expect(browserElementSize(descriptor)).toBe("100 × 40");
  });

  it("rejects malformed results and exposes runtime errors", () => {
    expect(decodeSideBrowserResult("not json")).toBeNull();
    expect(
      parseBrowserElementDescriptor({ selection: { componentName: "missing" } }),
    ).toBeNull();
    expect(runtimeError({ ok: false, error: "picker unavailable" })).toBe(
      "picker unavailable",
    );
    expect(browserPickerIsEnabled({ enabled: false })).toBe(false);
  });

  it("formats both cookie-clear outcomes", () => {
    const translate = (key: string) => key;
    expect(clearCookiesNotice(true, translate)).toBe(
      "side.browser.cookiesCleared",
    );
    expect(clearCookiesNotice(false, translate)).toBe(
      "side.browser.cookiesFailed",
    );
  });
});
