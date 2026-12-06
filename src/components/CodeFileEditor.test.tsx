/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import "@/test/jsdomStubs";
import { CodeFileEditor, type CodeIntelEditorOptions } from "./CodeFileEditor";

const mocks = vi.hoisted(() => ({
  lease: null as unknown,
  pluginCreate: vi.fn(() => []),
  pluginGet: vi.fn(() => true),
  definition: vi.fn(),
  references: vi.fn(),
  outline: vi.fn(),
}));

vi.mock("@/hooks/useLspSession", () => ({
  useLspSession: () => mocks.lease,
}));

vi.mock("@codemirror/lsp-client", () => ({
  LSPClient: class {},
  LSPPlugin: { create: mocks.pluginCreate, get: mocks.pluginGet },
  serverDiagnostics: vi.fn(),
}));

vi.mock("@/lib/codeIntel/api", () => ({
  codeIntelDefinition: mocks.definition,
  codeIntelReferences: mocks.references,
  codeIntelOutline: mocks.outline,
}));

const indexDefinition = {
  locations: [{ path: "src/index-target.ts", line: 4, column: 2, source: "index" as const }],
  confidence: "exact" as const,
  source: "index" as const,
};

function makeLease(request = vi.fn()) {
  return {
    sessionId: "session-1",
    client: {
      sync: vi.fn(),
      request,
      cancelRequest: vi.fn(),
    },
    uri: "file:///repo/src/main.ts",
    languageId: "typescript",
    server: {
      id: "ts",
      name: "TypeScript",
      source: "user",
      extensionToLanguage: { ts: "typescript" },
      state: "ready",
    },
    onFailure: vi.fn(() => vi.fn()),
    release: vi.fn(),
  };
}

function renderEditor(overrides: Partial<CodeIntelEditorOptions> = {}) {
  const onOpenLocation = vi.fn();
  const props: CodeIntelEditorOptions = {
    projectPath: "/repo",
    path: "src/main.ts",
    enabled: true,
    onOpenLocation,
    ...overrides,
  };
  const view = render(
    <CodeFileEditor
      value="const item = 1;"
      fileName="main.ts"
      onChange={() => {}}
      ariaLabel="Edit main.ts"
      codeIntel={props}
    />,
  );
  return { ...view, onOpenLocation, props };
}

async function pressCodeKey(container: HTMLElement, key: string, modifiers: Record<string, boolean> = {}) {
  const content = container.querySelector(".cm-content") as HTMLElement;
  await waitFor(() => expect(content).toBeTruthy());
  content.focus();
  await act(async () => {
    fireEvent.keyDown(content, { key, ...modifiers });
    fireEvent.keyUp(content, { key, ...modifiers });
    await Promise.resolve();
  });
}

beforeEach(() => {
  localStorage.clear();
  mocks.lease = null;
  mocks.pluginCreate.mockClear();
  mocks.pluginGet.mockReturnValue(true);
  mocks.definition.mockReset().mockResolvedValue(indexDefinition);
  mocks.references.mockReset().mockResolvedValue({ symbol: "item", locations: [], truncated: false });
  mocks.outline.mockReset().mockResolvedValue({ path: "src/main.ts", symbols: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CodeFileEditor LSP fallback", () => {
  it("prefers a non-empty LSP definition and keeps the LSP source label", async () => {
    const lspRequest = vi.fn().mockResolvedValue([{
      uri: "file:///repo/src/semantic.ts",
      range: { start: { line: 1, character: 2 }, end: { line: 1, character: 7 } },
    }]);
    mocks.lease = makeLease(lspRequest);
    const { container, onOpenLocation } = renderEditor();

    await waitFor(() => expect(mocks.pluginCreate).toHaveBeenCalled());
    await pressCodeKey(container, "F12");
    await waitFor(() => expect(onOpenLocation).toHaveBeenCalledWith({
      path: "src/semantic.ts",
      line: 2,
      column: 3,
      endLine: 2,
      endColumn: 8,
      source: "lsp",
    }));

    expect(lspRequest).toHaveBeenCalledWith("textDocument/definition", expect.any(Object));
    expect(mocks.definition).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", () => Promise.resolve([])],
    ["rejected", () => Promise.reject(new Error("server failed"))],
  ])("falls back to the index when LSP definition is %s", async (_label, response) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.lease = makeLease(vi.fn().mockImplementation(response));
    const { container, onOpenLocation } = renderEditor();

    await waitFor(() => expect(mocks.pluginCreate).toHaveBeenCalled());
    await pressCodeKey(container, "F12");
    await waitFor(() => expect(mocks.definition).toHaveBeenCalled());
    expect(onOpenLocation).toHaveBeenCalledWith(indexDefinition.locations[0]);
  });

  it("falls back immediately when the transport exits during an LSP request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let notifyFailure: ((error: Error) => void) | null = null;
    const lspRequest = vi.fn(() => new Promise<never>(() => {}));
    const lease = makeLease(lspRequest);
    lease.onFailure = vi.fn((handler: (error: Error) => void) => {
      notifyFailure = handler;
      return vi.fn();
    });
    mocks.lease = lease;
    const { container, onOpenLocation } = renderEditor();

    await waitFor(() => expect(mocks.pluginCreate).toHaveBeenCalled());
    await pressCodeKey(container, "F12");
    await waitFor(() => expect(notifyFailure).toBeTypeOf("function"));
    await act(async () => {
      notifyFailure?.(new Error("server exited"));
    });

    await waitFor(() => expect(mocks.definition).toHaveBeenCalled());
    expect(onOpenLocation).toHaveBeenCalledWith(indexDefinition.locations[0]);
  });

  it("merges LSP references before index-only matches and retains each source", async () => {
    const lspRequest = vi.fn().mockResolvedValue([
      {
        uri: "file:///repo/src/shared.ts",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
      },
    ]);
    mocks.lease = makeLease(lspRequest);
    mocks.references.mockResolvedValue({
      symbol: "item",
      locations: [
        { path: "src/shared.ts", line: 1, column: 1 },
        { path: "src/index-only.ts", line: 8, column: 2 },
      ],
      truncated: false,
    });
    const onReferenceCandidates = vi.fn();
    const { container } = renderEditor({ onReferenceCandidates });

    await waitFor(() => expect(mocks.pluginCreate).toHaveBeenCalled());
    await pressCodeKey(container, "F12", { shiftKey: true });
    await waitFor(() => expect(onReferenceCandidates).toHaveBeenCalled());

    expect(onReferenceCandidates.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ path: "src/shared.ts", source: "lsp" }),
      expect.objectContaining({ path: "src/index-only.ts", source: "index" }),
    ]);
    expect(lspRequest).toHaveBeenCalledWith("textDocument/references", expect.any(Object));
  });

  it("forwards truncated reference results to the picker callback", async () => {
    mocks.lease = makeLease(vi.fn().mockResolvedValue([]));
    mocks.references.mockResolvedValue({
      symbol: "item",
      locations: [
        { path: "src/a.ts", line: 1, column: 1 },
        { path: "src/b.ts", line: 2, column: 1 },
      ],
      truncated: true,
    });
    const onReferenceCandidates = vi.fn();
    const { container } = renderEditor({ onReferenceCandidates });

    await waitFor(() => expect(mocks.pluginCreate).toHaveBeenCalled());
    await pressCodeKey(container, "F12", { shiftKey: true });
    await waitFor(() => expect(onReferenceCandidates).toHaveBeenCalled());

    expect(onReferenceCandidates.mock.calls[0]?.[2]).toBe(true);
  });

  it("reports building state, then clears it after a successful request", async () => {
    mocks.definition
      .mockRejectedValueOnce(new Error("index is building"))
      .mockResolvedValue(indexDefinition);
    const onStatus = vi.fn();
    const { container } = renderEditor({ onStatus });

    await pressCodeKey(container, "F12");
    await waitFor(() => expect(onStatus).toHaveBeenLastCalledWith("building"));

    await pressCodeKey(container, "F12");
    await waitFor(() => expect(onStatus).toHaveBeenLastCalledWith(null));
  });

  it("prefers LSP document symbols and falls back when they are empty", async () => {
    const lspRequest = vi.fn().mockResolvedValue([{
      name: "main",
      kind: 12,
      range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
      children: [],
    }, {
      name: "helper",
      kind: 12,
      range: { start: { line: 5, character: 0 }, end: { line: 6, character: 1 } },
      children: [],
    }]);
    mocks.lease = makeLease(lspRequest);
    const onOutlineCandidates = vi.fn();
    const { container } = renderEditor({ onOutlineCandidates });

    await waitFor(() => expect(mocks.pluginCreate).toHaveBeenCalled());
    await pressCodeKey(container, "P", { ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(onOutlineCandidates).toHaveBeenCalled());
    expect(onOutlineCandidates.mock.calls[0]?.[0][0]).toMatchObject({
      path: "src/main.ts",
      line: 3,
      source: "lsp",
    });
    expect(mocks.outline).not.toHaveBeenCalled();

    mocks.pluginCreate.mockClear();
    mocks.lease = makeLease(vi.fn().mockResolvedValue([]));
    mocks.outline.mockResolvedValue({
      path: "src/main.ts",
      symbols: [{
        name: "indexed",
        kind: "function",
        line: 6,
        column: 1,
        endLine: 7,
        endColumn: 2,
        exported: false,
        children: [],
      }, {
        name: "second",
        kind: "function",
        line: 8,
        column: 1,
        endLine: 9,
        endColumn: 2,
        exported: false,
        children: [],
      }],
    });
    const fallbackView = renderEditor({ onOutlineCandidates });
    await waitFor(() => expect(mocks.pluginCreate).toHaveBeenCalled());
    await pressCodeKey(fallbackView.container, "P", { ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(mocks.outline).toHaveBeenCalled());
    expect(onOutlineCandidates.mock.calls.at(-1)?.[0][0]).toMatchObject({
      line: 6,
      source: "index",
    });
  });

  it("requests workspace symbols from Mod+Shift+O", async () => {
    const onWorkspaceSymbolsRequest = vi.fn();
    const { container } = renderEditor({ onWorkspaceSymbolsRequest });

    await pressCodeKey(container, "O", { ctrlKey: true, shiftKey: true });

    expect(onWorkspaceSymbolsRequest).toHaveBeenCalledWith(
      expect.objectContaining({ line: 1, column: expect.any(Number) }),
    );
  });

  it("does not attach the diagnostic-capable plugin until a ready session is available", async () => {
    const view = renderEditor();
    await waitFor(() => expect(view.container.querySelector(".cm-content")).toBeTruthy());
    expect(mocks.pluginCreate).not.toHaveBeenCalled();

    mocks.lease = makeLease();
    view.rerender(
      <CodeFileEditor
        value="const item = 1;"
        fileName="main.ts"
        onChange={() => {}}
        ariaLabel="Edit main.ts"
        codeIntel={view.props}
      />,
    );

    await waitFor(() => expect(mocks.pluginCreate).toHaveBeenCalledTimes(1));
  });

  it("keeps LSP navigation available when the symbol index is disabled", async () => {
    const lspRequest = vi.fn().mockResolvedValue([{
      uri: "file:///repo/src/semantic.ts",
      range: { start: { line: 1, character: 2 }, end: { line: 1, character: 7 } },
    }]);
    mocks.lease = makeLease(lspRequest);
    const { container, onOpenLocation } = renderEditor({ indexEnabled: false });

    await pressCodeKey(container, "F12");

    expect(lspRequest).toHaveBeenCalledWith("textDocument/definition", expect.any(Object));
    expect(mocks.definition).not.toHaveBeenCalled();
    expect(onOpenLocation).toHaveBeenCalledWith(expect.objectContaining({ source: "lsp" }));
  });

  it("skips index queries for disabled or remote code-intel configurations", async () => {
    const onWorkspaceSymbolsRequest = vi.fn();
    const disabled = renderEditor({
      indexEnabled: false,
      onWorkspaceSymbolsRequest,
    });
    await pressCodeKey(disabled.container, "O", { ctrlKey: true, shiftKey: true });
    await pressCodeKey(disabled.container, "F12");
    expect(onWorkspaceSymbolsRequest).not.toHaveBeenCalled();
    expect(mocks.definition).not.toHaveBeenCalled();
    cleanup();

    mocks.pluginCreate.mockClear();
    const remote = renderEditor({ remote: true });
    await pressCodeKey(remote.container, "F12");
    expect(mocks.definition).not.toHaveBeenCalled();
  });

  it("keeps the index-only path when there is no LSP session", async () => {
    const { container, onOpenLocation } = renderEditor();

    await pressCodeKey(container, "F12");

    expect(mocks.definition).toHaveBeenCalled();
    expect(onOpenLocation).toHaveBeenCalledWith(indexDefinition.locations[0]);
    expect(mocks.pluginCreate).not.toHaveBeenCalled();
  });
});

describe("code-intel request payload", () => {
  it("omits the draft for a clean buffer so the host answers from the index", async () => {
    const { container } = renderEditor();

    await pressCodeKey(container, "F12");
    await waitFor(() => expect(mocks.definition).toHaveBeenCalled());

    expect(mocks.definition.mock.calls[0][0].text).toBeUndefined();
  });

  it("sends the live buffer while it has unsaved edits", async () => {
    const { container } = renderEditor({ dirty: true });

    await pressCodeKey(container, "F12");
    await waitFor(() => expect(mocks.definition).toHaveBeenCalled());

    expect(mocks.definition.mock.calls[0][0].text).toBe("const item = 1;");
  });
});
