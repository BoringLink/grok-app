import { describe, expect, it } from "vitest";
import {
  dependencyCount,
  dependencyLayers,
  prepareDependencyTree,
  uniqueDependencyEdges,
} from "./dependencyTree";
import type { DependencyEdge } from "./types";

const pathKey = (path: string | null | undefined) => path ?? "";

function edge(
  fromPath: string,
  toPath: string | null,
  line: number,
  specifier = `./${toPath ?? "missing"}`,
): DependencyEdge {
  return {
    fromPath,
    toPath,
    specifier,
    kind: "static",
    line,
    resolved: toPath !== null,
  };
}

describe("dependency tree helpers", () => {
  it("deduplicates repeated edges returned for both directions", () => {
    const forward = edge("root.ts", "shared.ts", 1);
    const reverse = edge("consumer.ts", "root.ts", 2);
    const edges = [forward, reverse, forward, reverse];

    expect(uniqueDependencyEdges(edges, pathKey)).toEqual([reverse, forward]);
    expect(dependencyCount(edges, "root.ts", pathKey)).toBe(1);
    expect(
      dependencyLayers("root.ts", edges, 1, "both", pathKey)[0]?.edges,
    ).toEqual([
      { edge: reverse, targetPath: "consumer.ts" },
      { edge: forward, targetPath: "shared.ts" },
    ]);
  });

  it("does not revisit nodes through cycles", () => {
    const layers = dependencyLayers(
      "root.ts",
      [
        edge("root.ts", "a.ts", 1),
        edge("a.ts", "root.ts", 2),
        edge("a.ts", "b.ts", 3),
        edge("b.ts", "a.ts", 4),
      ],
      4,
      "both",
      pathKey,
    );

    expect(layers.map((layer) => layer.depth)).toEqual([1, 2, 3, 4]);
    expect(layers[2]?.edges).toEqual([]);
    expect(layers[3]?.edges).toEqual([]);
    expect(layers.flatMap((layer) => layer.edges).map(({ targetPath }) => targetPath))
      .not.toContain("root.ts");
  });

  it("respects the requested depth", () => {
    const edges = [
      edge("root.ts", "a.ts", 1),
      edge("a.ts", "b.ts", 2),
      edge("b.ts", "c.ts", 3),
    ];

    expect(dependencyLayers("root.ts", edges, 2, "imports", pathKey)).toEqual([
      { depth: 1, edges: [{ edge: edges[0]!, targetPath: "a.ts" }] },
      { depth: 2, edges: [{ edge: edges[1]!, targetPath: "b.ts" }] },
    ]);
  });

  it.each([
    ["node", { maxNodes: 2, maxEdges: 10 }],
    ["edge", { maxNodes: 10, maxEdges: 1 }],
  ])("marks a %s limit as truncated", (_label, limits) => {
    const prepared = prepareDependencyTree(
      {
        edges: [edge("root.ts", "a.ts", 1), edge("root.ts", "b.ts", 2)],
        truncated: false,
      },
      "root.ts",
      pathKey,
      limits,
    );

    expect(prepared.edges).toHaveLength(1);
    expect(prepared.truncated).toBe(true);
  });

  it("preserves host truncation and sorts layers deterministically", () => {
    const edges = [
      edge("root.ts", "z.ts", 1),
      edge("root.ts", "a.ts", 3),
      edge("root.ts", "a.ts", 1),
    ];
    const prepared = prepareDependencyTree(
      { edges, truncated: true },
      "root.ts",
      pathKey,
    );
    const reversed = dependencyLayers(
      "root.ts",
      [...edges].reverse(),
      1,
      "imports",
      pathKey,
    );

    expect(prepared.truncated).toBe(true);
    expect(reversed[0]?.edges.map(({ targetPath, edge: found }) => [targetPath, found.line]))
      .toEqual([
        ["a.ts", 1],
        ["a.ts", 3],
        ["z.ts", 1],
      ]);
  });
});
