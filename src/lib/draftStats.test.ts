import { describe, expect, it } from "vitest";
import { countDraftChars } from "./draftStats";

describe("countDraftChars", () => {
  it("counts empty as 0", () => {
    expect(countDraftChars("")).toBe(0);
  });

  it("counts ASCII characters including spaces and newlines", () => {
    expect(countDraftChars("hi")).toBe(2);
    expect(countDraftChars("a b")).toBe(3);
    expect(countDraftChars("a\nb")).toBe(3);
  });

  it("counts Unicode code points (emoji-safe)", () => {
    expect(countDraftChars("你好")).toBe(2);
    // Single emoji may be one or more code points; surrogate pairs collapse via [...]
    expect(countDraftChars("👍")).toBe(1);
    expect(countDraftChars("a👍b")).toBe(3);
  });
});
