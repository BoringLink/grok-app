/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@/test/jsdomStubs";
import type { SessionFileChange } from "@/lib/sessionChanges";
import { FilesWorkspace } from "./FilesWorkspace";

const apiMocks = vi.hoisted(() => ({
  fsListDir: vi.fn(),
  sshListDir: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  isTauri: () => true,
  projectFileIndexSearch: vi.fn(async () => ({
    hits: [],
    truncated: false,
    indexTruncated: false,
  })),
  fsListDir: apiMocks.fsListDir,
  sshListDir: apiMocks.sshListDir,
  settingsGet: vi.fn(),
  settingsSet: vi.fn(),
}));

vi.mock("@/components/OpenLocationButton", () => ({
  OpenLocationButton: () => null,
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/components/resource-viewer/useResourceFileTabs", () => ({
  useResourceFileTabs: () => ({
    activeTab: null,
    openFile: vi.fn(),
    openAbsoluteFile: vi.fn(),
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

const dir = (name: string) => ({
  name,
  relativePath: name,
  isDir: true,
  size: 0,
  ext: "",
});

const file = (path: string) => ({
  name: path.split("/").at(-1) || path,
  relativePath: path,
  isDir: false,
  size: 1,
  ext: "ts",
});

const change = (
  path: string,
  updatedAt: string,
  status = "completed",
  toolCallId = `call:${path}`,
): SessionFileChange => ({
  path,
  name: path.split("/").at(-1) || path,
  toolKind: "write",
  status,
  updatedAt,
  toolCallId,
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  apiMocks.fsListDir.mockReset();
  apiMocks.sshListDir.mockReset();
});

const baseProps = {
  locale: "en",
  projectName: "repo",
  treeVisible: true,
  onTreeVisibleChange: vi.fn(),
  paneActive: true,
  sessionChanges: [] as SessionFileChange[],
};

const expandKey = (projectPath: string) =>
  `grok-app.resourceTreeExpand:${projectPath}`;

describe("FilesWorkspace tree expansion restore", () => {
  it("lists persisted expanded dirs so the restored chevrons match the rows", async () => {
    localStorage.setItem(
      expandKey("/repo"),
      JSON.stringify({ "": true, src: true, "src/lib": true }),
    );
    apiMocks.fsListDir.mockImplementation(
      async (_projectPath: string, relativePath: string) => {
        if (!relativePath) return [dir("src")];
        if (relativePath === "src") return [dir("src/lib")];
        if (relativePath === "src/lib") return [file("src/lib/deep.ts")];
        return [];
      },
    );

    render(<FilesWorkspace {...baseProps} projectPath="/repo" />);

    expect(await screen.findByText("deep.ts")).toBeInTheDocument();
    expect(apiMocks.fsListDir).toHaveBeenCalledWith("/repo", "src");
    expect(apiMocks.fsListDir).toHaveBeenCalledWith("/repo", "src/lib");
  });

  it("drops a persisted expand key whose dir can no longer be listed", async () => {
    localStorage.setItem(
      expandKey("/repo"),
      JSON.stringify({ "": true, gone: true }),
    );
    apiMocks.fsListDir.mockImplementation(
      async (_projectPath: string, relativePath: string) => {
        if (!relativePath) return [dir("gone")];
        throw new Error("ENOENT");
      },
    );

    render(<FilesWorkspace {...baseProps} projectPath="/repo" />);

    expect(await screen.findByText("gone")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem(expandKey("/repo")) || "{}"),
      ).toEqual({ "": true }),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("drops a restored SSH expansion when the remote directory cannot be listed", async () => {
    localStorage.setItem(
      expandKey("/remote/repo"),
      JSON.stringify({ "": true, src: true }),
    );
    apiMocks.sshListDir.mockImplementation(async (_alias: string, path: string) => {
      if (path === "/remote/repo") {
        return { ok: true, entries: [{ name: "src", isDir: true }] };
      }
      return { ok: false, errorCode: "missing", error: "remote directory missing" };
    });

    render(
      <FilesWorkspace
        {...baseProps}
        projectPath="/remote/repo"
        sshAlias="remote"
      />,
    );

    expect(await screen.findByText("src")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem(expandKey("/remote/repo")) || "{}"),
      ).toEqual({ "": true }),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps a project's expand map out of another project's storage", async () => {
    apiMocks.fsListDir.mockImplementation(
      async (_projectPath: string, relativePath: string) => {
        if (!relativePath) return [dir("src")];
        return [file("src/old.ts")];
      },
    );

    const view = render(<FilesWorkspace {...baseProps} projectPath="/repo" />);
    await userEvent.click((await screen.findByText("src")).closest("button")!);
    expect(await screen.findByText("old.ts")).toBeInTheDocument();

    view.rerender(<FilesWorkspace {...baseProps} projectPath="/other" />);

    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem(expandKey("/other")) || "{}"),
      ).toEqual({ "": true }),
    );
    expect(
      JSON.parse(localStorage.getItem(expandKey("/repo")) || "{}"),
    ).toEqual({ "": true, src: true });
  });

  it("does not let an old project's in-flight listing block restored expansion", async () => {
    localStorage.setItem(
      expandKey("/repo"),
      JSON.stringify({ "": true, src: true }),
    );
    localStorage.setItem(
      expandKey("/other"),
      JSON.stringify({ "": true, src: true }),
    );
    let resolveOldListing!: (entries: ReturnType<typeof file>[]) => void;
    const oldListing = new Promise<ReturnType<typeof file>[]>((resolve) => {
      resolveOldListing = resolve;
    });
    apiMocks.fsListDir.mockImplementation(
      async (project: string, relativePath: string) => {
        if (!relativePath) return [dir("src")];
        if (project === "/repo") return oldListing;
        return [file("src/new.ts")];
      },
    );

    const view = render(<FilesWorkspace {...baseProps} projectPath="/repo" />);
    await waitFor(() =>
      expect(apiMocks.fsListDir).toHaveBeenCalledWith("/repo", "src"),
    );

    view.rerender(<FilesWorkspace {...baseProps} projectPath="/other" />);

    expect(await screen.findByText("new.ts")).toBeInTheDocument();
    await act(async () => {
      resolveOldListing([file("src/old.ts")]);
      await oldListing;
    });
    expect(screen.queryByText("old.ts")).not.toBeInTheDocument();
  });

  it("discards a pending tree load when the project is cleared", async () => {
    let resolveRoot!: (entries: ReturnType<typeof file>[]) => void;
    const staleRoot = new Promise<ReturnType<typeof file>[]>((resolve) => {
      resolveRoot = resolve;
    });
    apiMocks.fsListDir.mockReturnValue(staleRoot);

    const view = render(<FilesWorkspace {...baseProps} projectPath="/repo" />);
    await waitFor(() =>
      expect(apiMocks.fsListDir).toHaveBeenCalledWith("/repo", ""),
    );

    view.rerender(<FilesWorkspace {...baseProps} projectPath="" />);
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    await act(async () => {
      resolveRoot([file("stale.ts")]);
      await staleRoot;
    });

    expect(screen.queryByText("stale.ts")).not.toBeInTheDocument();
  });

  it("keeps expanded children listed when the active file changes", async () => {
        apiMocks.fsListDir.mockImplementation(
      async (_projectPath: string, relativePath: string) => {
        if (!relativePath) return [dir("src")];
        return [file("src/old.ts"), file("src/next.ts")];
      },
    );

    const view = render(<FilesWorkspace {...baseProps} projectPath="/repo" />);
    await userEvent.click((await screen.findByText("src")).closest("button")!);
    expect(await screen.findByText("old.ts")).toBeInTheDocument();
    const reads = apiMocks.fsListDir.mock.calls.length;

    view.rerender(
      <FilesWorkspace
        {...baseProps}
        projectPath="/repo"
        activePath="/repo/src/next.ts"
      />,
    );

    expect(await screen.findByText("next.ts")).toBeInTheDocument();
    expect(screen.getByText("old.ts")).toBeInTheDocument();
    expect(apiMocks.fsListDir.mock.calls.length).toBe(reads);
  });
});

describe("FilesWorkspace session-change refresh", () => {
  it("refreshes once per path set, catches up after hidden, and preserves expanded children on failure", async () => {
    let phase = 0;
    apiMocks.fsListDir.mockImplementation(
      async (_projectPath: string, relativePath: string) => {
        if (!relativePath) {
          return [dir("src"), ...(phase > 0 ? [file("README.md")] : [])];
        }
        if (relativePath !== "src") return [];
        if (phase === 3) throw new Error("nested read failed");
        return [
          file("src/old.ts"),
          ...(phase > 0 ? [file("src/fresh.ts")] : []),
          ...(phase > 1 ? [file("src/hidden.ts")] : []),
        ];
      },
    );

    const props = {
      locale: "en",
      projectPath: "/repo",
      projectName: "repo",
      treeVisible: true,
      onTreeVisibleChange: vi.fn(),
      paneActive: true,
      sessionChanges: [] as SessionFileChange[],
    };
    const view = render(<FilesWorkspace {...props} />);

    const src = await screen.findByText("src");
    await userEvent.click(src.closest("button")!);
    expect(await screen.findByText("old.ts")).toBeInTheDocument();
    expect(apiMocks.fsListDir).toHaveBeenCalledTimes(2);

    phase = 1;
    view.rerender(
      <FilesWorkspace
        {...props}
        sessionChanges={[
          change(
            "src/fresh.ts",
            "2026-08-25T01:00:00Z",
            "in_progress",
            "call:fresh",
          ),
        ]}
      />,
    );
    await waitFor(() => expect(apiMocks.fsListDir).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("fresh.ts")).not.toBeInTheDocument();

    view.rerender(
      <FilesWorkspace
        {...props}
        sessionChanges={[
          change(
            "src/fresh.ts",
            "2026-08-25T01:00:01Z",
            "completed",
            "call:fresh",
          ),
        ]}
      />,
    );
    expect(await screen.findByText("fresh.ts")).toBeInTheDocument();
    expect(apiMocks.fsListDir).toHaveBeenCalledTimes(4);

    view.rerender(
      <FilesWorkspace
        {...props}
        sessionChanges={[
          change(
            "src/fresh.ts",
            "2026-08-25T02:00:00Z",
            "completed",
            "call:fresh",
          ),
        ]}
      />,
    );
    await waitFor(() => expect(apiMocks.fsListDir).toHaveBeenCalledTimes(4));

    phase = 2;
    view.rerender(
      <FilesWorkspace
        {...props}
        paneActive={false}
        sessionChanges={[change("src/hidden.ts", "2026-08-25T03:00:00Z")]}
      />,
    );
    await waitFor(() => expect(apiMocks.fsListDir).toHaveBeenCalledTimes(4));

    view.rerender(
      <FilesWorkspace
        {...props}
        sessionChanges={[change("src/hidden.ts", "2026-08-25T03:00:00Z")]}
      />,
    );
    expect(await screen.findByText("hidden.ts")).toBeInTheDocument();
    expect(apiMocks.fsListDir).toHaveBeenCalledTimes(6);

    phase = 3;
    view.rerender(
      <FilesWorkspace
        {...props}
        sessionChanges={[change("src/failed.ts", "2026-08-25T04:00:00Z")]}
      />,
    );
    await waitFor(() => expect(apiMocks.fsListDir).toHaveBeenCalledTimes(8));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "nested read failed",
    );
    expect(screen.getByText("hidden.ts")).toBeInTheDocument();
  });

  it("discards an older soft refresh when a newer completed revision wins", async () => {
    let resolveStale!: (value: ReturnType<typeof file>[]) => void;
    const staleRead = new Promise<ReturnType<typeof file>[]>((resolve) => {
      resolveStale = resolve;
    });
    let rootReads = 0;
    apiMocks.fsListDir.mockImplementation(
      async (_projectPath: string, relativePath: string) => {
        if (relativePath) return [];
        rootReads += 1;
        if (rootReads === 1) return [file("base.ts")];
        if (rootReads === 2) return staleRead;
        return [file("latest.ts")];
      },
    );

    const props = {
      locale: "en",
      projectPath: "/repo",
      projectName: "repo",
      treeVisible: true,
      onTreeVisibleChange: vi.fn(),
      paneActive: true,
      sessionChanges: [] as SessionFileChange[],
    };
    const view = render(<FilesWorkspace {...props} />);
    expect(await screen.findByText("base.ts")).toBeInTheDocument();

    view.rerender(
      <FilesWorkspace
        {...props}
        sessionChanges={[
          change("same.ts", "2026-08-25T05:00:00Z", "completed", "call:1"),
        ]}
      />,
    );
    await waitFor(() => expect(apiMocks.fsListDir).toHaveBeenCalledTimes(2));

    view.rerender(
      <FilesWorkspace
        {...props}
        sessionChanges={[
          change("same.ts", "2026-08-25T05:00:01Z", "completed", "call:2"),
        ]}
      />,
    );
    expect(await screen.findByText("latest.ts")).toBeInTheDocument();

    await act(async () => {
      resolveStale([file("stale.ts")]);
      await staleRead;
    });
    await waitFor(() => {
      expect(screen.getByText("latest.ts")).toBeInTheDocument();
      expect(screen.queryByText("stale.ts")).not.toBeInTheDocument();
    });
  });
});
