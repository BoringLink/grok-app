import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import {
  codeIntelCancel,
  codeIntelDefinition,
  codeIntelDependencyTree,
  codeIntelOutline,
  codeIntelReferences,
  codeIntelStatus,
  codeIntelWorkspaceSymbols,
  normalizeDependencyTreeInput,
  normalizeDependencyTree,
  normalizeStatus,
  normalizeWorkspaceSymbolsResult,
} from "./api";

const invokeMock = vi.mocked(invoke);

beforeEach(() => {
  invokeMock.mockReset();
});

describe("normalizeDependencyTreeInput", () => {
  const base = { projectPath: "/repo", path: "src/index.ts" };

  it("defaults to depth 1 and direction both", () => {
    expect(normalizeDependencyTreeInput(base)).toEqual({
      ...base,
      depth: 1,
      direction: "both",
    });
  });

  it("clamps depth into 1..3", () => {
    expect(normalizeDependencyTreeInput({ ...base, depth: 0 }).depth).toBe(1);
    expect(normalizeDependencyTreeInput({ ...base, depth: 9 }).depth).toBe(3);
    expect(normalizeDependencyTreeInput({ ...base, depth: 2.7 }).depth).toBe(2);
  });

  it("falls back to both for an unknown direction", () => {
    expect(
      normalizeDependencyTreeInput({
        ...base,
        direction: "sideways" as unknown as "both",
      }).direction,
    ).toBe("both");
  });

  it("rejects empty paths", () => {
    expect(() => normalizeDependencyTreeInput({ ...base, path: "  " })).toThrow(
      /path is required/,
    );
    expect(() =>
      normalizeDependencyTreeInput({ ...base, projectPath: "" }),
    ).toThrow(/projectPath is required/);
  });
});

describe("normalizeStatus", () => {
  it("keeps valid fields and fills missing ones", () => {
    expect(
      normalizeStatus(
        {
          root: "/repo",
          dbPath: "/data/code-intel/x.sqlite",
          indexedFiles: 12,
          symbolCount: 40,
          building: true,
          languages: ["typescript", 7],
        },
        "/repo",
      ),
    ).toEqual({
      projectPath: "/repo",
      root: "/repo",
      dbPath: "/data/code-intel/x.sqlite",
      schemaVersion: 0,
      indexedFiles: 12,
      symbolCount: 40,
      importCount: 0,
      lastBuildMs: 0,
      lastAccessMs: 0,
      building: true,
      truncated: false,
      languages: ["typescript"],
    });
  });

  it("returns an empty shape for a non-object payload", () => {
    const status = normalizeStatus(null, "/repo");

    expect(status.indexedFiles).toBe(0);
    expect(status.building).toBe(false);
    expect(status.languages).toEqual([]);
  });
});

describe("normalizeDependencyTree", () => {
  it("drops malformed nodes and edges and infers resolved", () => {
    const tree = normalizeDependencyTree(
      {
        root: "src/index.ts",
        nodes: [{ path: "src/index.ts" }, null, { nope: true }],
        edges: [
          {
            fromPath: "src/index.ts",
            toPath: "src/helper.ts",
            specifier: "./helper",
            kind: "static",
            line: 1,
          },
          { fromPath: "src/index.ts" },
        ],
        truncated: true,
      },
      "src/index.ts",
    );

    expect(tree.nodes).toHaveLength(1);
    expect(tree.edges).toHaveLength(1);
    expect(tree.edges[0]?.resolved).toBe(true);
    expect(tree.truncated).toBe(true);
  });
});

describe("code index cancellation", () => {
  it("validates the project root and calls the host cancellation command", async () => {
    invokeMock.mockResolvedValue(undefined);

    await codeIntelCancel("/repo");

    expect(invokeMock).toHaveBeenCalledWith("code_intel_cancel", {
      projectPath: "/repo",
    });
  });
});

describe("workspace symbol search", () => {
  it("clamps the result limit and normalizes symbols", async () => {
    invokeMock.mockResolvedValue({
      symbols: [{
        name: "sharedTarget",
        kind: "function",
        path: "src/shared.ts",
        line: 4,
        column: 1,
        endLine: 6,
        endColumn: 2,
        exported: true,
      }],
      building: false,
      truncated: true,
    });

    const result = await codeIntelWorkspaceSymbols({
      projectPath: "/repo",
      query: " shared ",
      limit: 500,
    });

    expect(invokeMock).toHaveBeenCalledWith("code_intel_workspace_symbols", {
      projectPath: "/repo",
      query: "shared",
      limit: 200,
    });
    expect(result).toMatchObject({
      building: false,
      truncated: true,
      symbols: [{ name: "sharedTarget", path: "src/shared.ts", exported: true }],
    });
  });

  it("rejects overlong queries before invoking the host", async () => {
    await expect(
      codeIntelWorkspaceSymbols({ projectPath: "/repo", query: "x".repeat(201) }),
    ).rejects.toThrow("query must be a string of at most 200 characters");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("normalizes malformed host results to an empty list", () => {
    expect(normalizeWorkspaceSymbolsResult({ symbols: "invalid" })).toEqual({
      symbols: [],
      building: false,
      truncated: false,
    });
  });
});

describe("invoke wrappers", () => {
  it("sends camelCase args and normalizes the definition result", async () => {
    invokeMock.mockResolvedValue({
      locations: [{ path: "src/b.ts", line: 4, column: 2 }],
      confidence: "import",
      source: "index",
    });

    const result = await codeIntelDefinition({
      projectPath: "/repo",
      path: "src/a.ts",
      line: 3,
      column: 1,
      text: "import { b } from './b';",
    });

    expect(invokeMock).toHaveBeenCalledWith("code_intel_definition", {
      projectPath: "/repo",
      path: "src/a.ts",
      line: 3,
      column: 1,
      text: "import { b } from './b';",
    });
    expect(result.locations).toEqual([{ path: "src/b.ts", line: 4, column: 2 }]);
    expect(result.confidence).toBe("import");
  });

  it("omits the draft text when it was not provided", async () => {
    invokeMock.mockResolvedValue({ locations: [] });

    await codeIntelDefinition({
      projectPath: "/repo",
      path: "src/a.ts",
      line: 1,
      column: 1,
    });

    expect(invokeMock.mock.calls[0]?.[1]).not.toHaveProperty("text");
  });

  it("rejects positions below 1 before invoking", async () => {
    await expect(
      codeIntelReferences({ projectPath: "/repo", path: "src/a.ts", line: 0, column: 1 }),
    ).rejects.toThrow(/line and column/);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("passes through host errors", async () => {
    invokeMock.mockRejectedValue(new Error("index unavailable"));

    await expect(codeIntelStatus("/repo")).rejects.toThrow("index unavailable");
  });

  it("normalizes outline children", async () => {
    invokeMock.mockResolvedValue({
      path: "src/a.ts",
      symbols: [
        {
          name: "run",
          kind: "function",
          line: 2,
          column: 1,
          endLine: 4,
          endColumn: 2,
          exported: true,
          children: [],
        },
      ],
    });

    const outline = await codeIntelOutline("/repo", "src/a.ts");

    expect(outline.symbols[0]?.name).toBe("run");
    expect(outline.path).toBe("src/a.ts");
  });

  it("sends the clamped dependency query", async () => {
    invokeMock.mockResolvedValue({ nodes: [], edges: [], truncated: false });

    await codeIntelDependencyTree({
      projectPath: "/repo",
      path: "src/a.ts",
      depth: 10,
      direction: "importedBy",
    });

    expect(invokeMock).toHaveBeenCalledWith("code_intel_dependency_tree", {
      projectPath: "/repo",
      path: "src/a.ts",
      depth: 3,
      direction: "importedBy",
    });
  });
});
