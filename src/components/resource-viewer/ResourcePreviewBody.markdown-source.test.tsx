/**
 * @vitest-environment jsdom
 * Markdown 编辑模式必须进入源码编辑器（CodeMirror），而不是富文本渲染。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import "@/test/jsdomStubs";
import { createT } from "@/i18n";
import type { FileTab } from "./types";
import { ResourcePreviewBody } from "./ResourcePreviewBody";

const editorProps = vi.hoisted(
  () => ({ code: null as Record<string, unknown> | null }),
);

vi.mock("@/lib/api", () => ({ isTauri: () => true }));

vi.mock("@/components/ui/tooltip", () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/components/CodeFileEditor", () => ({
  CodeFileEditor: (props: Record<string, unknown>) => {
    editorProps.code = props;
    return <div data-testid="code-file-editor" />;
  },
}));

vi.mock("@/components/MarkdownTiptapEditor", () => ({
  MarkdownTiptapEditor: () => <div data-testid="tiptap-editor" />,
}));

vi.mock("./MarkdownFindPreview", () => ({
  MarkdownFindPreview: () => <div data-testid="markdown-preview" />,
}));

const tr = createT("en");

function markdownTab(overrides: Partial<FileTab> = {}): FileTab {
  const text = "---\nname: demo\n---\n# hi\n";
  return {
    id: "tab-md",
    relativePath: "notes.md",
    name: "notes.md",
    absolutePath: "/repo/notes.md",
    preview: {
      kind: "markdown",
      text,
      name: "notes.md",
      relativePath: "notes.md",
      absolutePath: "/repo/notes.md",
      truncated: false,
      error: null,
    } as FileTab["preview"],
    mediaSrc: null,
    error: null,
    loading: false,
    tabKind: "file",
    draftText: text,
    baselineText: text,
    editMode: true,
    saving: false,
    ...overrides,
  };
}

const baseProps = {
  tr,
  locale: "en" as const,
  sideMode: "files" as const,
  diffView: null,
  diffLayout: "unified" as const,
  setDiffLayout: vi.fn(),
  projectPath: "/repo",
  pathCopyFlash: false,
  diffDecisionByPath: {},
  restorableAfterByPath: {},
  diffActionBusy: false,
  diffHunks: [],
  remainingHunkCount: 0,
  setDiffCommentError: vi.fn(),
  setDiffCommentNote: vi.fn(),
  setDiffCommentTarget: vi.fn(),
  openChangeInEditor: vi.fn(),
  openChangeInPane: vi.fn(),
  revealChangePath: vi.fn(),
  copyChangePath: vi.fn(),
  updateActiveDraft: vi.fn(),
  saveActiveFile: vi.fn(),
  revertActiveDraft: vi.fn(),
  toggleActiveEditMode: vi.fn(),
  runAcceptFile: vi.fn(),
  requestRejectFile: vi.fn(),
  runRestoreFile: vi.fn(),
  runAcceptHunk: vi.fn(),
  runRejectHunk: vi.fn(),
  requestBatchAcceptHunks: vi.fn(),
  requestBatchRejectHunks: vi.fn(),
};

afterEach(() => {
  cleanup();
  editorProps.code = null;
});

describe("ResourcePreviewBody markdown edit mode", () => {
  it("mounts the source editor with markdown highlighting", async () => {
    render(<ResourcePreviewBody {...baseProps} activeTab={markdownTab()} />);

    expect(await screen.findByTestId("code-file-editor")).toBeInTheDocument();
    expect(screen.queryByTestId("tiptap-editor")).not.toBeInTheDocument();
    expect(editorProps.code?.language).toBe("markdown");
    expect(editorProps.code?.value).toContain("name: demo");
  });

  it("does not hand markdown to the code-intelligence host", async () => {
    render(
      <ResourcePreviewBody
        {...baseProps}
        activeTab={markdownTab()}
        codeIntel={{
          projectPath: "/repo",
          path: "notes.md",
          enabled: true,
          onOpenLocation: vi.fn(),
        }}
      />,
    );

    await screen.findByTestId("code-file-editor");
    expect(editorProps.code?.codeIntel).toBeUndefined();
  });

  it("keeps the rendered preview while edit mode is off", () => {
    render(
      <ResourcePreviewBody
        {...baseProps}
        activeTab={markdownTab({ editMode: false })}
      />,
    );

    expect(screen.getByTestId("markdown-preview")).toBeInTheDocument();
    expect(screen.queryByTestId("code-file-editor")).not.toBeInTheDocument();
  });
});
