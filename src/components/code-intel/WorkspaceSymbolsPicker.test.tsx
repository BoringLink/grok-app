/**
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageKey } from "@/i18n";
import * as codeIntelApi from "@/lib/codeIntel/api";
import { WorkspaceSymbolsPicker } from "./WorkspaceSymbolsPicker";

const tr = (key: MessageKey) => key;

const SYMBOLS = {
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
  truncated: false,
};

beforeEach(() => {
  vi.spyOn(codeIntelApi, "codeIntelWorkspaceSymbols").mockResolvedValue(SYMBOLS);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("WorkspaceSymbolsPicker", () => {
  it("searches the project and opens the selected symbol", async () => {
    const onSelect = vi.fn();
    render(
      <WorkspaceSymbolsPicker
        open
        projectPath="/repo"
        indexEnabled
        initialQuery="shared"
        tr={tr}
        onSelect={onSelect}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByText("sharedTarget")).toBeInTheDocument();
    expect(codeIntelApi.codeIntelWorkspaceSymbols).toHaveBeenCalledWith({
      projectPath: "/repo",
      query: "shared",
      limit: 100,
    });
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "chainRoot" },
    });
    await waitFor(() =>
      expect(codeIntelApi.codeIntelWorkspaceSymbols).toHaveBeenLastCalledWith({
        projectPath: "/repo",
        query: "chainRoot",
        limit: 100,
      }),
    );
    fireEvent.click(screen.getByRole("option"));

    expect(onSelect).toHaveBeenCalledWith({
      path: "src/shared.ts",
      line: 4,
      column: 1,
      endLine: 6,
      endColumn: 2,
      source: "index",
    });
  });

  it("refreshes results after the host finishes indexing", async () => {
    vi.mocked(codeIntelApi.codeIntelWorkspaceSymbols).mockResolvedValueOnce({
      symbols: [],
      building: true,
      truncated: false,
    });
    render(
      <WorkspaceSymbolsPicker
        open
        projectPath="/repo"
        indexEnabled
        initialQuery="shared"
        tr={tr}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByText("sharedTarget", {}, { timeout: 3_000 })).toBeInTheDocument();
    expect(codeIntelApi.codeIntelWorkspaceSymbols).toHaveBeenCalledTimes(2);
  });

  it("shows a truncation notice when the host limits results", async () => {
    vi.mocked(codeIntelApi.codeIntelWorkspaceSymbols).mockResolvedValueOnce({
      ...SYMBOLS,
      truncated: true,
    });
    render(
      <WorkspaceSymbolsPicker
        open
        projectPath="/repo"
        indexEnabled
        initialQuery="shared"
        tr={tr}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByText("sharedTarget")).toBeInTheDocument();
    expect(
      screen.getByText("codeIntel.workspaceSymbolsTruncated"),
    ).toBeInTheDocument();
  });

  it("shows empty and failed states", async () => {
    vi.mocked(codeIntelApi.codeIntelWorkspaceSymbols).mockResolvedValueOnce({
      symbols: [],
      building: false,
      truncated: false,
    });
    const view = render(
      <WorkspaceSymbolsPicker
        open
        projectPath="/repo"
        indexEnabled
        initialQuery="missing"
        tr={tr}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("codeIntel.workspaceSymbolsEmpty")).toBeInTheDocument();

    view.unmount();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(codeIntelApi.codeIntelWorkspaceSymbols)
      .mockReset()
      .mockRejectedValueOnce(new Error("offline"));
    render(
      <WorkspaceSymbolsPicker
        open
        projectPath="/repo"
        indexEnabled
        initialQuery="failure"
        tr={tr}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "codeIntel.workspaceSymbolsFailed",
    );
  });

  it("closes on Escape from the search input", () => {
    const onClose = vi.fn();
    render(
      <WorkspaceSymbolsPicker
        open
        projectPath="/repo"
        indexEnabled
        initialQuery=""
        tr={tr}
        onSelect={() => {}}
        onClose={onClose}
      />,
    );

    act(() => fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
