import { describe, expect, it } from "vitest";
import {
  defaultResourceEditMode,
  isFsWriteConflict,
  isResourceDraftDirty,
  isResourceTextEditable,
  showsEditModeToggle,
} from "./resourceEdit";

describe("isResourceTextEditable", () => {
  it("allows code/text/markdown with body", () => {
    expect(
      isResourceTextEditable({ kind: "code", text: "fn main() {}", truncated: false }),
    ).toBe(true);
    expect(
      isResourceTextEditable({ kind: "markdown", text: "# hi", truncated: false }),
    ).toBe(true);
  });

  it("rejects truncated or binary/media", () => {
    expect(
      isResourceTextEditable({ kind: "code", text: "x", truncated: true }),
    ).toBe(false);
    expect(
      isResourceTextEditable({ kind: "image", text: null, truncated: false }),
    ).toBe(false);
    expect(
      isResourceTextEditable({ kind: "binary", text: null, truncated: false }),
    ).toBe(false);
  });
});

describe("isResourceDraftDirty", () => {
  it("compares draft to baseline", () => {
    expect(isResourceDraftDirty(null, "a")).toBe(false);
    expect(isResourceDraftDirty("a", "a")).toBe(false);
    expect(isResourceDraftDirty("b", "a")).toBe(true);
  });
});

describe("isFsWriteConflict / defaultResourceEditMode", () => {
  it("detects conflict prefix", () => {
    expect(isFsWriteConflict("CONFLICT: file changed on disk")).toBe(true);
    expect(isFsWriteConflict("write temp: disk full")).toBe(false);
  });

  it("opens source kinds directly in the editor", () => {
    expect(defaultResourceEditMode("code")).toBe(true);
    expect(defaultResourceEditMode("json")).toBe(true);
    expect(defaultResourceEditMode("config")).toBe(true);
    expect(defaultResourceEditMode("css")).toBe(true);
    expect(defaultResourceEditMode("csv")).toBe(true);
    expect(defaultResourceEditMode("text")).toBe(true);
  });

  it("keeps rendered kinds on the preview", () => {
    expect(defaultResourceEditMode("markdown")).toBe(false);
    expect(defaultResourceEditMode("html")).toBe(false);
  });

  it("shows the Edit toggle only where a rendered preview exists", () => {
    expect(showsEditModeToggle("markdown")).toBe(true);
    expect(showsEditModeToggle("HTML")).toBe(true);
    expect(showsEditModeToggle("code")).toBe(false);
    expect(showsEditModeToggle("json")).toBe(false);
    expect(showsEditModeToggle(null)).toBe(false);
  });
});
