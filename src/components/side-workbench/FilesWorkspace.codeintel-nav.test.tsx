/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@/test/jsdomStubs";
import type { CodeIntelEditorOptions } from "@/components/CodeFileEditor";
import { CODE_INTEL_SYMBOL_INDEX_PREF_KEY } from "@/lib/codeIntel/settingsPref";
import { FilesWorkspace } from "./FilesWorkspace";

const apiMocks = vi.hoisted(() => ({
  fsListDir: vi.fn(),
  projectFileIndexSearch: vi.fn(),
}));

const codeIntelMocks = vi.hoisted(() => ({
  codeIntelStatus: vi.fn(),
  codeIntelDependencyTree: vi.fn(),
  config: null as CodeIntelEditorOptions | null,
}));

const tabMocks = vi.hoisted(() => {
  const text =
    'import { sharedTarget } from "./shared";\nexport const x = sharedTarget();\n';
  return {
    openAbsoluteFile: vi.fn(),
    activeTab: {
      id: "tab-main",
      relativePath: "src/main.ts",
      name: "main.ts",
      absolutePath: "/repo/src/main.ts",
      preview: {
        kind: "code",
        text,
        name: "main.ts",
        relativePath: "src/main.ts",
        absolutePath: "/repo/src/main.ts",
        truncated: false,
        error: null,
      },
      mediaSrc: null,
      error: null,
      loading: false,
      tabKind: "file",
      draftText: text,
      baselineText: text,
      editMode: false,
      saving: false,
    },
  };
});

vi.mock("@/lib/api", () => ({
  isTauri: () => true,
  fsListDir: apiMocks.fsListDir,
  projectFileIndexSearch: apiMocks.projectFileIndexSearch,
  sshListDir: vi.fn(),
  settingsGet: vi.fn(),
  settingsSet: vi.fn(),
}));

vi.mock("@/lib/codeIntel/api", () => ({
  codeIntelStatus: codeIntelMocks.codeIntelStatus,
  codeIntelDependencyTree: codeIntelMocks.codeIntelDependencyTree,
  DEPENDENCY_DEPTH_MAX: 3,
}));

vi.mock("@/components/OpenLocationButton", () => ({
  OpenLocationButton: () => null,
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/components/resource-viewer/ResourcePreviewBody", () => ({
  ResourcePreviewBody: (props: { codeIntel?: CodeIntelEditorOptions }) => {
    codeIntelMocks.config = props.codeIntel ?? null;
    return (
      <>
        <button
          type="button"
          onClick={() =>
            props.codeIntel?.onOpenLocation({
              path: "src/shared.ts",
              line: 3,
              column: 5,
            })
          }
        >
          jump
        </button>
        <button
          type="button"
          data-testid="report-code-intel-building"
          onClick={() => props.codeIntel?.onStatus?.("building")}
        />
        <button
          type="button"
          data-testid="clear-code-intel-status"
          onClick={() => props.codeIntel?.onStatus?.(null)}
        />
        <button
          type="button"
          data-testid="report-truncated-references"
          onClick={() =>
            props.codeIntel?.onReferenceCandidates?.(
              [
                { path: "src/a.ts", line: 2, column: 1 },
                { path: "src/b.ts", line: 4, column: 1 },
              ],
              { path: "src/main.ts", line: 1, column: 1 },
              true,
            )
          }
        />
      </>
    );
  },
}));

vi.mock("@/components/resource-viewer/useResourceFileTabs", () => ({
  useResourceFileTabs: () => ({
    activeTab: tabMocks.activeTab,
    activeTabEditable: false,
    openFile: vi.fn(),
    openAbsoluteFile: tabMocks.openAbsoluteFile,
    updateActiveDraft: vi.fn(),
    saveActiveFile: vi.fn(),
    revertActiveDraft: vi.fn(),
    toggleActiveEditMode: vi.fn(),
    filesTabsEmpty: null,
    dirtyPaths: [],
    closeByPath: vi.fn(() => true),
    discardTabId: null,
    setDiscardTabId: vi.fn(),
    closeTabForced: vi.fn(),
    conflictTabId: null,
    setConflictTabId: vi.fn(),
    reloadActiveFile: vi.fn(),
  }),
}));

const baseProps = {
  locale: "en",
  projectPath: "/repo",
  projectName: "repo",
  treeVisible: true,
  onTreeVisibleChange: vi.fn(),
  activePath: "src/main.ts",
  paneActive: true,
  sessionChanges: [],
};

beforeEach(() => {
  localStorage.clear();
  codeIntelMocks.codeIntelStatus.mockResolvedValue({
    building: false,
    indexedFiles: 1,
  });
  codeIntelMocks.codeIntelDependencyTree.mockResolvedValue({
    root: "/repo/src/main.ts",
    nodes: [],
    edges: [],
    truncated: false,
  });
  apiMocks.fsListDir.mockResolvedValue([]);
  apiMocks.projectFileIndexSearch.mockResolvedValue({
    hits: [],
    truncated: false,
    indexTruncated: false,
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
  codeIntelMocks.config = null;
});

describe("FilesWorkspace code-intel navigation", () => {
  it("reports jumps to the side-tab registry with the target focus", async () => {
    const onFileOpen = vi.fn();
    render(<FilesWorkspace {...baseProps} onFileOpen={onFileOpen} />);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "jump" })).toBeInTheDocument(),
    );
    await userEvent.click(screen.getByRole("button", { name: "jump" }));

    expect(onFileOpen).toHaveBeenCalledWith("src/shared.ts", "shared.ts", {
      line: 3,
      column: 5,
    });
    // The pane still opens locally so the jump renders even without a parent.
    expect(tabMocks.openAbsoluteFile).toHaveBeenCalledWith(
      "src/shared.ts",
      undefined,
      { line: 3, column: 5 },
    );
  });

  it("skips dependency queries when the symbol index is disabled", async () => {
    localStorage.setItem(CODE_INTEL_SYMBOL_INDEX_PREF_KEY, "0");
    render(<FilesWorkspace {...baseProps} />);

    await waitFor(() => expect(codeIntelMocks.config?.indexEnabled).toBe(false));
    expect(codeIntelMocks.codeIntelStatus).not.toHaveBeenCalled();
    expect(codeIntelMocks.codeIntelDependencyTree).not.toHaveBeenCalled();
  });

  it("shows localized editor status and clears it when requested", async () => {
    localStorage.setItem(CODE_INTEL_SYMBOL_INDEX_PREF_KEY, "0");
    render(<FilesWorkspace {...baseProps} />);

    await waitFor(() =>
      expect(screen.getByTestId("report-code-intel-building")).toBeInTheDocument(),
    );
    await userEvent.click(screen.getByTestId("report-code-intel-building"));
    expect(screen.getByTestId("files-code-intel-status")).toHaveTextContent(
      "Indexing project…",
    );
    await userEvent.click(screen.getByTestId("clear-code-intel-status"));
    expect(screen.queryByTestId("files-code-intel-status")).not.toBeInTheDocument();
  });

  it("groups truncated reference candidates and shows the index limit notice", async () => {
    localStorage.setItem(CODE_INTEL_SYMBOL_INDEX_PREF_KEY, "0");
    render(<FilesWorkspace {...baseProps} />);

    await waitFor(() =>
      expect(screen.getByTestId("report-truncated-references")).toBeInTheDocument(),
    );
    await userEvent.click(screen.getByTestId("report-truncated-references"));
    expect(
      await screen.findByText("Reference results were truncated at the index limit."),
    ).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "src/a.ts" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "src/b.ts" })).toBeInTheDocument();
  });
});
