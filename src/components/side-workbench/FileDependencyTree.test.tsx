/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createT } from "@/i18n";
import type {
  CodeIntelStatus,
  DependencyEdge,
  DependencyTree,
} from "@/lib/codeIntel/types";
import {
  FileDependencyTree,
  isCodeIntelDependencyPathSupported,
} from "./FileDependencyTree";

const apiMocks = vi.hoisted(() => ({
  codeIntelStatus: vi.fn(),
  codeIntelDependencyTree: vi.fn(),
}));

vi.mock("@/lib/codeIntel/api", () => ({
  codeIntelStatus: apiMocks.codeIntelStatus,
  codeIntelDependencyTree: apiMocks.codeIntelDependencyTree,
  DEPENDENCY_DEPTH_MAX: 3,
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

const ROOT = "/repo/src/main.ts";
const STATUS: CodeIntelStatus = {
  projectPath: "/repo",
  root: "/repo",
  dbPath: "/app-data/code-intel/repo.sqlite",
  schemaVersion: 1,
  indexedFiles: 4,
  symbolCount: 8,
  importCount: 5,
  lastBuildMs: 0,
  lastAccessMs: 0,
  building: false,
  truncated: false,
  languages: ["typescript"],
};
const DIRECT_EDGES: DependencyEdge[] = [
  {
    fromPath: ROOT,
    toPath: "/repo/src/util.ts",
    specifier: "./util",
    kind: "static",
    line: 3,
    resolved: true,
  },
  {
    fromPath: ROOT,
    toPath: null,
    specifier: "@missing/module",
    kind: "static",
    line: 8,
    resolved: false,
  },
  {
    fromPath: "/repo/src/consumer.ts",
    toPath: ROOT,
    specifier: "./main",
    kind: "static",
    line: 4,
    resolved: true,
  },
  {
    fromPath: "/repo/src/consumer.ts",
    toPath: ROOT,
    specifier: "./main",
    kind: "static",
    line: 11,
    resolved: true,
  },
];

function treeForDepth(depth = 1): DependencyTree {
  const deeper: DependencyEdge[] =
    depth > 1
      ? [
          {
            fromPath: "/repo/src/util.ts",
            toPath: "/repo/src/leaf.ts",
            specifier: "./leaf",
            kind: "static",
            line: 6,
            resolved: true,
          },
        ]
      : [];
  if (depth > 2) {
    deeper.push({
      fromPath: "/repo/src/leaf.ts",
      toPath: "/repo/src/deep.ts",
      specifier: "./deep",
      kind: "static",
      line: 2,
      resolved: true,
    });
  }
  return {
    root: ROOT,
    nodes: [
      { path: ROOT, language: "typescript", kind: "file" },
      { path: "/repo/src/util.ts", language: "typescript", kind: "file" },
      { path: "/repo/src/consumer.ts", language: "typescript", kind: "file" },
      ...(depth > 1
        ? [{ path: "/repo/src/leaf.ts", language: "typescript", kind: "file" as const }]
        : []),
      ...(depth > 2
        ? [{ path: "/repo/src/deep.ts", language: "typescript", kind: "file" as const }]
        : []),
    ],
    edges: [...DIRECT_EDGES, ...deeper],
    truncated: depth > 2,
  };
}

function renderTree(props?: { projectPath?: string; path?: string }) {
  const onOpenLocation = vi.fn();
  const onSearchInProject = vi.fn();
  const view = render(
    <FileDependencyTree
      tr={createT("en")}
      projectPath={props?.projectPath ?? "/repo"}
      path={props?.path ?? "src/main.ts"}
      onOpenLocation={onOpenLocation}
      onSearchInProject={onSearchInProject}
    />,
  );
  return { ...view, onOpenLocation, onSearchInProject };
}

async function waitForInitialTree() {
  await waitFor(() => {
    expect(apiMocks.codeIntelDependencyTree).toHaveBeenCalled();
    expect(screen.getByTestId("files-dependency-toggle")).toBeEnabled();
  });
}

async function openDrawer() {
  await waitForInitialTree();
  await userEvent.click(screen.getByTestId("files-dependency-toggle"));
  return screen.getByTestId("files-dependency-drawer");
}

beforeEach(() => {
  apiMocks.codeIntelStatus.mockReset().mockResolvedValue(STATUS);
  apiMocks.codeIntelDependencyTree
    .mockReset()
    .mockImplementation(async (input: { depth?: number }) =>
      treeForDepth(input.depth ?? 1),
    );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("FileDependencyTree", () => {
  it("recognizes only indexed source file extensions", () => {
    expect(isCodeIntelDependencyPathSupported("src/app.tsx")).toBe(true);
    expect(isCodeIntelDependencyPathSupported("README.md")).toBe(false);
  });

  it("opens and closes the drawer from the toolbar and scrim", async () => {
    renderTree();
    await openDrawer();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await userEvent.click(screen.getByTestId("files-dependency-close"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId("files-dependency-toggle"));
    fireEvent.click(
      screen
        .getByTestId("files-dependency-overlay")
        .querySelector(".rp-dependency-overlay__scrim")!,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens import targets at their start and imported-by sources at the import line", async () => {
    const { onOpenLocation } = renderTree();
    await openDrawer();

    expect(screen.getByRole("heading", { name: "Imports" })).toBeInTheDocument();
    expect(screen.getByText("./util")).toBeInTheDocument();
    expect(screen.getByText("Line 3")).toBeInTheDocument();
    expect(screen.getByText("Resolved")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Imported by" })).toBeInTheDocument();
    expect(screen.getByText("2 imports")).toBeInTheDocument();

    const importTarget = screen.getByRole("button", { name: /src\/util\.ts/ });
    expect(importTarget).toHaveAttribute("title", "/repo/src/util.ts");
    await userEvent.click(importTarget);
    expect(onOpenLocation).toHaveBeenCalledWith({
      path: "/repo/src/util.ts",
      line: 1,
      column: 1,
    });

    await userEvent.click(screen.getByTestId("files-dependency-imported-by"));
    expect(onOpenLocation).toHaveBeenLastCalledWith({
      path: "/repo/src/consumer.ts",
      line: 4,
      column: 1,
    });
  });

  it("matches host edges that use the canonical spelling of a symlinked root", async () => {
    // macOS: the host canonicalizes /var → /private/var before returning edges.
    apiMocks.codeIntelDependencyTree.mockImplementation(async () => ({
      root: "/private/var/folders/t/repo/src/main.ts",
      nodes: [],
      edges: [
        {
          fromPath: "/private/var/folders/t/repo/src/main.ts",
          toPath: "/private/var/folders/t/repo/src/shared.ts",
          specifier: "./shared",
          kind: "static" as const,
          line: 1,
          resolved: true,
        },
        {
          fromPath: "/private/var/folders/t/repo/src/consumer.ts",
          toPath: "/private/var/folders/t/repo/src/main.ts",
          specifier: "./main",
          kind: "static" as const,
          line: 2,
          resolved: true,
        },
      ],
      truncated: false,
    }));
    const { onOpenLocation } = renderTree({
      projectPath: "/var/folders/t/repo",
      path: "src/main.ts",
    });
    await openDrawer();

    expect(screen.getByText("./shared")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /src\/shared\.ts/ })).toBeInTheDocument();
    expect(screen.getByText("1 imports")).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("files-dependency-imported-by"));
    expect(onOpenLocation).toHaveBeenCalledWith({
      path: "/private/var/folders/t/repo/src/consumer.ts",
      line: 2,
      column: 1,
    });
  });

  it("shows unresolved imports and delegates project search for the specifier", async () => {
    const { onSearchInProject } = renderTree();
    await openDrawer();

    expect(screen.getByRole("heading", { name: "Unresolved" })).toBeInTheDocument();
    expect(screen.getAllByText("@missing/module")).toHaveLength(2);
    expect(screen.getByText("Unresolved", { selector: ".rp-dependency-row__meta span" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Search in project" }));
    expect(onSearchInProject).toHaveBeenCalledWith("@missing/module");
  });

  it("expands up to three layers, reports truncation, and collapses to one layer", async () => {
    const { onOpenLocation } = renderTree();
    await openDrawer();

    await userEvent.click(screen.getByRole("button", { name: "Expand dependencies" }));
    await screen.findByText("src/leaf.ts");
    expect(apiMocks.codeIntelDependencyTree).toHaveBeenLastCalledWith({
      projectPath: "/repo",
      path: "src/main.ts",
      depth: 2,
      direction: "both",
    });
    const expandedTarget = screen.getByRole("button", { name: /src\/leaf\.ts/ });
    expect(expandedTarget).toHaveAttribute("title", "/repo/src/leaf.ts");
    await userEvent.click(expandedTarget);
    expect(onOpenLocation).toHaveBeenCalledWith({
      path: "/repo/src/leaf.ts",
      line: 1,
      column: 1,
    });

    await userEvent.click(screen.getByRole("button", { name: "Expand to 3 layers" }));
    await screen.findByText("The dependency results were truncated at the index limit.");
    expect(screen.getByText("src/deep.ts")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Collapse to 1 layer" }));
    await waitFor(() =>
      expect(apiMocks.codeIntelDependencyTree).toHaveBeenLastCalledWith({
        projectPath: "/repo",
        path: "src/main.ts",
        depth: 1,
        direction: "both",
      }),
    );
    expect(screen.queryByText("src/deep.ts")).not.toBeInTheDocument();
  });

  it("switches the API direction to imported-by", async () => {
    renderTree();
    await openDrawer();
    await userEvent.click(screen.getByRole("button", { name: "Imported by" }));

    await waitFor(() =>
      expect(apiMocks.codeIntelDependencyTree).toHaveBeenLastCalledWith({
        projectPath: "/repo",
        path: "src/main.ts",
        depth: 1,
        direction: "importedBy",
      }),
    );
    expect(screen.getByRole("heading", { name: "Imported by" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Imports" })).not.toBeInTheDocument();
  });

  it("shows the empty state", async () => {
    apiMocks.codeIntelDependencyTree.mockResolvedValue({
      root: ROOT,
      nodes: [{ path: ROOT, language: "typescript", kind: "file" }],
      edges: [],
      truncated: false,
    });
    renderTree();
    await openDrawer();
    expect(screen.getByRole("heading", { name: "Imports" }).parentElement).toHaveTextContent(
      "No imports or dependencies found.",
    );
  });

  it("shows an inline error and retries a failed request", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    apiMocks.codeIntelDependencyTree
      .mockRejectedValueOnce(new Error("index storage unavailable"))
      .mockResolvedValueOnce(treeForDepth());
    renderTree();
    await openDrawer();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load dependencies.",
    );
    expect(screen.queryByRole("dialog", { name: /error/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("./util");
    errorLog.mockRestore();
  });

  it("shows unsupported language without clickable dependency rows", async () => {
    apiMocks.codeIntelDependencyTree.mockRejectedValue(
      new Error("unsupported language"),
    );
    renderTree();
    fireEvent.click(screen.getByTestId("files-dependency-toggle"));

    expect(await screen.findByText("This file type does not support jumps")).toBeInTheDocument();
    expect(screen.queryByTestId("files-dependency-import")).not.toBeInTheDocument();
    expect(screen.getByTestId("files-dependency-toggle")).toBeDisabled();
  });

  it("shows indexing progress, disables the trigger, and offers retry after indexing completes", async () => {
    vi.useFakeTimers();
    apiMocks.codeIntelStatus
      .mockResolvedValueOnce({ ...STATUS, building: true, indexedFiles: 2 })
      .mockResolvedValueOnce({ ...STATUS, building: false });
    const onOpenLocation = vi.fn();
    render(
      <FileDependencyTree
        tr={createT("en")}
        projectPath="/repo"
        path="src/main.ts"
        onOpenLocation={onOpenLocation}
        onSearchInProject={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("files-dependency-toggle"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Indexing project… 2 files indexed",
    );
    expect(screen.getByTestId("files-dependency-toggle")).toBeDisabled();
    expect(apiMocks.codeIntelDependencyTree).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByText("Indexing finished. Retry the dependency lookup.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMocks.codeIntelDependencyTree).toHaveBeenCalledTimes(1);
  });

  it("ignores a tree response from a previous file", async () => {
    let resolveOld!: (value: DependencyTree) => void;
    apiMocks.codeIntelDependencyTree.mockImplementation(
      (input: { path: string; depth?: number }) =>
        input.path.endsWith("old.ts")
          ? new Promise<DependencyTree>((resolve) => {
              resolveOld = resolve;
            })
          : Promise.resolve({
              root: "/repo/src/new.ts",
              nodes: [
                { path: "/repo/src/new.ts", language: "typescript", kind: "file" },
                { path: "/repo/src/new-target.ts", language: "typescript", kind: "file" },
              ],
              edges: [
                {
                  fromPath: "/repo/src/new.ts",
                  toPath: "/repo/src/new-target.ts",
                  specifier: "./new-target",
                  kind: "static",
                  line: 2,
                  resolved: true,
                },
              ],
              truncated: false,
            }),
    );
    const props = {
      tr: createT("en"),
      projectPath: "/repo",
      onOpenLocation: vi.fn(),
      onSearchInProject: vi.fn(),
    };
    const view = render(
      <FileDependencyTree {...props} path="src/old.ts" />,
    );
    await waitFor(() => expect(resolveOld).toBeDefined());

    view.rerender(<FileDependencyTree {...props} path="src/new.ts" />);
    await waitFor(() => expect(apiMocks.codeIntelDependencyTree).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId("files-dependency-toggle")).toBeEnabled());
    await userEvent.click(screen.getByTestId("files-dependency-toggle"));
    expect(await screen.findByText("./new-target")).toBeInTheDocument();

    await act(async () => {
      resolveOld(treeForDepth());
      await Promise.resolve();
    });
    expect(screen.getByText("./new-target")).toBeInTheDocument();
    expect(screen.queryByText("./util")).not.toBeInTheDocument();
  });
});
