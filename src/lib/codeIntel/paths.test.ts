import { describe, expect, it } from "vitest";
import { toAbsolutePath, toProjectRelative } from "./paths";

describe("toProjectRelative", () => {
  it("strips the project root", () => {
    expect(toProjectRelative("/repo", "/repo/src/main.ts")).toBe("src/main.ts");
  });

  it("accepts already-relative paths", () => {
    expect(toProjectRelative("/repo", "src/main.ts")).toBe("src/main.ts");
  });

  it("normalizes Windows separators", () => {
    expect(toProjectRelative("C:\\repo", "C:\\repo\\src\\main.ts")).toBe("src/main.ts");
  });

  it("rejects paths outside the project root", () => {
    expect(toProjectRelative("/repo", "/other/main.ts")).toBeNull();
    expect(toProjectRelative("/repo", "/repo-sibling/main.ts")).toBeNull();
  });

  it("returns null without a project root for absolute paths", () => {
    expect(toProjectRelative(null, "/repo/main.ts")).toBeNull();
    expect(toProjectRelative(null, "src/main.ts")).toBe("src/main.ts");
  });

  it("matches canonical /private spellings of symlinked roots", () => {
    // macOS: /var → /private/var, the host canonicalizes read results.
    expect(
      toProjectRelative("/var/folders/t/repo", "/private/var/folders/t/repo/src/main.ts"),
    ).toBe("src/main.ts");
    expect(
      toProjectRelative("/private/var/folders/t/repo", "/var/folders/t/repo/src/main.ts"),
    ).toBe("src/main.ts");
    expect(toProjectRelative("/tmp/repo", "/private/tmp/repo/a.ts")).toBe("a.ts");
    expect(toProjectRelative("/tmp/repo", "/tmp/repo/a.ts")).toBe("a.ts");
  });

  it("still rejects unrelated roots that only share a symlink prefix", () => {
    expect(
      toProjectRelative("/var/folders/t/repo", "/private/var/folders/u/repo/a.ts"),
    ).toBeNull();
    expect(toProjectRelative("/private/repo", "/tmp/repo/a.ts")).toBeNull();
  });
});

describe("toAbsolutePath", () => {
  it("joins relative paths onto the project root", () => {
    expect(toAbsolutePath("/repo", "src/main.ts")).toBe("/repo/src/main.ts");
    expect(toAbsolutePath("/repo/", "/src/main.ts")).toBe("/src/main.ts");
  });

  it("keeps absolute paths unchanged", () => {
    expect(toAbsolutePath("/repo", "/elsewhere/main.ts")).toBe("/elsewhere/main.ts");
    expect(toAbsolutePath("C:\\repo", "D:/main.ts")).toBe("D:/main.ts");
  });

  it("returns the relative path when no root is known", () => {
    expect(toAbsolutePath(null, "src/main.ts")).toBe("src/main.ts");
  });
});
