import { describe, expect, it } from "vitest";
import {
  codeIntelCommandFor,
  isModifierClick,
  toOneBasedLocation,
} from "./modifierClick";

describe("isModifierClick", () => {
  it("uses Meta on macOS", () => {
    expect(isModifierClick({ metaKey: true, ctrlKey: false }, "mac")).toBe(true);
    expect(isModifierClick({ metaKey: false, ctrlKey: true }, "mac")).toBe(false);
  });

  it("uses Ctrl on other platforms", () => {
    expect(isModifierClick({ metaKey: false, ctrlKey: true }, "other")).toBe(true);
    expect(isModifierClick({ metaKey: true, ctrlKey: false }, "other")).toBe(false);
  });
});

describe("codeIntelCommandFor", () => {
  it("maps F12 to definition and Shift+F12 to references", () => {
    expect(codeIntelCommandFor({ key: "F12" })).toBe("definition");
    expect(codeIntelCommandFor({ key: "F12", shiftKey: true })).toBe("references");
  });

  it("ignores other keys", () => {
    expect(codeIntelCommandFor({ key: "F11" })).toBeNull();
    expect(codeIntelCommandFor({ key: "F12", shiftKey: false })).toBe("definition");
  });
});

describe("toOneBasedLocation", () => {
  it("accepts positive integers", () => {
    expect(toOneBasedLocation(3, 7)).toEqual({ line: 3, column: 7 });
  });

  it("rejects zero, negatives, fractions and non-finite values", () => {
    expect(toOneBasedLocation(0, 1)).toBeNull();
    expect(toOneBasedLocation(1, 0)).toBeNull();
    expect(toOneBasedLocation(-1, 2)).toBeNull();
    expect(toOneBasedLocation(1.5, 2)).toBeNull();
    expect(toOneBasedLocation(Number.NaN, 2)).toBeNull();
    expect(toOneBasedLocation(Number.POSITIVE_INFINITY, 2)).toBeNull();
  });
});
