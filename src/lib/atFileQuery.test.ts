import { describe, expect, it } from "vitest";
import {
  rankAtFileHits,
  scoreAtFileHit,
  toAtFileHits,
} from "./atFileQuery";

describe("rankAtFileHits", () => {
  const hits = [
    { path: "/p/a/package.json", name: "package.json", relativePath: "a/package.json", mtimeMs: 1 },
    { path: "/p/package-lock.json", name: "package-lock.json", relativePath: "package-lock.json", mtimeMs: 2 },
    { path: "/p/README.md", name: "README.md", relativePath: "README.md", mtimeMs: 9 },
  ];

  it("ranks package.json first for packa", () => {
    const ranked = rankAtFileHits(hits, "packa");
    expect(ranked[0]!.name).toBe("package.json");
  });

  it("empty query keeps recent first", () => {
    const ranked = rankAtFileHits(hits, "");
    expect(ranked[0]!.name).toBe("README.md");
  });
});

describe("scoreAtFileHit", () => {
  it("exact name beats prefix", () => {
    const exact = scoreAtFileHit(
      { path: "/x", name: "foo", relativePath: "foo" },
      "foo",
    );
    const prefix = scoreAtFileHit(
      { path: "/x", name: "foobar", relativePath: "foobar" },
      "foo",
    );
    expect(exact).toBeGreaterThan(prefix);
  });
});

describe("toAtFileHits", () => {
  it("keeps a directory hit marked as a directory", () => {
    // Arrange — the composer picks the reference kind from this flag
    const hits = [
      {
        path: "/p/src",
        name: "src",
        relativePath: "src",
        mtimeMs: 2,
        isDir: true,
      },
      {
        path: "/p/src/a.ts",
        name: "a.ts",
        relativePath: "src/a.ts",
        mtimeMs: 1,
      },
    ];

    // Act
    const entries = toAtFileHits(hits);

    // Assert
    expect(entries).toEqual([
      {
        path: "/p/src",
        name: "src",
        relativePath: "src",
        mtimeMs: 2,
        isDir: true,
      },
      {
        path: "/p/src/a.ts",
        name: "a.ts",
        relativePath: "src/a.ts",
        mtimeMs: 1,
        isDir: false,
      },
    ]);
  });

  it("survives ranking, so the panel still knows it is a directory", () => {
    // Arrange / Act — the @ panel ranks after mapping the hits
    const ranked = rankAtFileHits(
      toAtFileHits([
        { path: "/p/other.md", name: "other.md", relativePath: "other.md" },
        {
          path: "/p/components",
          name: "components",
          relativePath: "components",
          isDir: true,
        },
      ]),
      "components",
    );

    // Assert
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.isDir).toBe(true);
  });
});
