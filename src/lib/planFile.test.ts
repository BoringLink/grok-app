import { describe, expect, it } from "vitest";
import {
  resolvePlanFileView,
  shortPlanPathLabel,
  type PlanFileRead,
} from "@/lib/planFile";

function read(overrides: Partial<PlanFileRead>): PlanFileRead {
  return {
    status: "ok",
    path: "/Users/me/.grok/sessions/p/abc/plan.md",
    displayPath: "~/.grok/sessions/p/abc/plan.md",
    body: null,
    fingerprint: "1:2",
    changed: false,
    error: null,
    ...overrides,
  };
}

describe("shortPlanPathLabel", () => {
  it("keeps short paths whole", () => {
    expect(shortPlanPathLabel("~/.grok/plan.md")).toBe("~/.grok/plan.md");
  });

  it("keeps the home root and the last two segments of long paths", () => {
    expect(
      shortPlanPathLabel(
        "~/.grok/sessions/%2FUsers%2Fme%2Fproject%2Fgrok-app/0193f-abc-def/plan.md",
        40,
      ),
    ).toBe("~/…/0193f-abc-def/plan.md");
  });

  it("keeps an absolute root for paths outside home", () => {
    expect(
      shortPlanPathLabel("/private/var/folders/lk/xyz/T/session-1/plan.md", 30),
    ).toBe("/…/session-1/plan.md");
  });

  it("uses backslashes for Windows paths", () => {
    expect(
      shortPlanPathLabel("C:\\Users\\me\\.grok\\sessions\\long-project\\abc\\plan.md", 24),
    ).toBe("C:\\…\\abc\\plan.md");
  });

  it("returns an empty label for a missing path", () => {
    expect(shortPlanPathLabel(null)).toBe("");
  });
});

describe("resolvePlanFileView", () => {
  it("renders the file body when the file is readable", () => {
    const view = resolvePlanFileView({
      file: read({ status: "ok" }),
      fileBody: "# Plan\n",
      memoryBody: "# Older plan\n",
      sawFile: true,
    });
    expect(view).toEqual({ source: "file", markdown: "# Plan" });
  });

  it("falls back to the in-memory body when the file is missing", () => {
    const view = resolvePlanFileView({
      file: read({ status: "missing" }),
      fileBody: null,
      memoryBody: "# Plan from chat\n",
      sawFile: false,
    });
    expect(view).toEqual({
      source: "memory",
      markdown: "# Plan from chat",
      reason: "missing",
    });
  });

  it("falls back to the in-memory body when the file is unreadable", () => {
    const view = resolvePlanFileView({
      file: read({ status: "unreadable", error: "permission denied" }),
      fileBody: null,
      memoryBody: "# Plan\n",
      sawFile: true,
    });
    expect(view).toMatchObject({ source: "memory", reason: "unreadable" });
  });

  it("reports no plan yet when there is no file and no body", () => {
    expect(
      resolvePlanFileView({
        file: read({ status: "missing" }),
        fileBody: null,
        memoryBody: "",
        sawFile: false,
      }),
    ).toEqual({ source: "none", reason: "noPlan" });
    expect(
      resolvePlanFileView({
        file: read({ status: "noSession", path: null, displayPath: null }),
        fileBody: null,
        memoryBody: null,
        sawFile: false,
      }),
    ).toEqual({ source: "none", reason: "noPlan" });
  });

  it("reports a missing file once a file shown earlier disappears", () => {
    expect(
      resolvePlanFileView({
        file: read({ status: "missing" }),
        fileBody: null,
        memoryBody: "",
        sawFile: true,
      }),
    ).toEqual({ source: "none", reason: "missing" });
  });

  it("reports an unreadable file without a body to fall back on", () => {
    expect(
      resolvePlanFileView({
        file: read({ status: "unreadable", error: "file too large" }),
        fileBody: null,
        memoryBody: null,
        sawFile: false,
      }),
    ).toEqual({ source: "none", reason: "unreadable" });
  });

  it("treats a blank plan file like no file", () => {
    expect(
      resolvePlanFileView({
        file: read({ status: "ok" }),
        fileBody: "  \n",
        memoryBody: "# Plan\n",
        sawFile: true,
      }),
    ).toMatchObject({ source: "memory", reason: "missing" });
  });

  it("reports no plan yet before the first read completes", () => {
    expect(
      resolvePlanFileView({
        file: null,
        fileBody: null,
        memoryBody: null,
        sawFile: false,
      }),
    ).toEqual({ source: "none", reason: "noPlan" });
  });
});
