/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as hostApi from "@/lib/api";
import * as codeIntelApi from "@/lib/codeIntel/api";
import { invoke } from "@tauri-apps/api/core";
import {
  CODE_INTEL_SEMANTIC_PREF_KEY,
  CODE_INTEL_SYMBOL_INDEX_PREF_KEY,
} from "@/lib/codeIntel/settingsPref";
import type { CodeIntelStatus } from "@/lib/codeIntel/types";
import { CodeIntelSettingsCard } from "./CodeIntelSettingsCard";

const STATUS: CodeIntelStatus = {
  projectPath: "/repo",
  root: "/repo",
  dbPath: "/app-data/code-intel/repo.sqlite",
  schemaVersion: 1,
  indexedFiles: 12,
  symbolCount: 40,
  importCount: 8,
  lastBuildMs: 1_700_000_000_000,
  lastAccessMs: 1_700_000_000_000,
  building: false,
  truncated: false,
  languages: ["typescript", "rust"],
};

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

function renderCard(projectPath: string | null = "/repo", remote = false) {
  return render(
    <CodeIntelSettingsCard locale="en" projectPath={projectPath} remote={remote} />,
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(hostApi, "isTauri").mockReturnValue(true);
  vi.spyOn(codeIntelApi, "codeIntelStatus").mockResolvedValue(STATUS);
  vi.spyOn(codeIntelApi, "codeIntelReindex").mockResolvedValue(STATUS);
  vi.spyOn(codeIntelApi, "codeIntelCancel").mockResolvedValue();
  vi.mocked(invoke).mockResolvedValue({
    projectPath: "/repo",
    projectConfigUsed: false,
    servers: [],
    configErrors: [],
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("CodeIntelSettingsCard", () => {
  it("defaults symbol indexing and semantic enhancement to on and renders index status", async () => {
    renderCard();

    expect(await screen.findByText("Indexed files: 12")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Enable symbol index" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("switch", {
      name: "Enable semantic enhancement (language servers)",
    })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("40 symbols")).toBeInTheDocument();
    expect(screen.getByText("/app-data/code-intel/repo.sqlite")).toBeInTheDocument();
    expect(screen.getByText("Languages: typescript, rust")).toBeInTheDocument();
    expect(localStorage.getItem(CODE_INTEL_SYMBOL_INDEX_PREF_KEY)).toBeNull();
    expect(localStorage.getItem(CODE_INTEL_SEMANTIC_PREF_KEY)).toBeNull();
  });

  it("persists semantic enhancement changes and shows a neutral unconfigured state", async () => {
    renderCard();

    const toggle = await screen.findByRole("switch", {
      name: "Enable semantic enhancement (language servers)",
    });
    expect(await screen.findByText("No language servers are configured.")).toBeInTheDocument();
    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem(CODE_INTEL_SEMANTIC_PREF_KEY)).toBe("0");
  });

  it("renders language-server state, source, and a safe failure reason", async () => {
    vi.mocked(invoke).mockResolvedValue({
      projectPath: "/repo",
      projectConfigUsed: true,
      servers: [{
        id: "typescript",
        name: "TypeScript",
        source: "project",
        extensionToLanguage: { ts: "typescript" },
        state: "failed",
        reason: "command was not found on PATH",
      }],
      configErrors: [],
    });
    renderCard();

    expect(await screen.findByText("TypeScript")).toBeInTheDocument();
    expect(screen.getByText("Project")).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("Reason: command was not found on PATH")).toBeInTheDocument();
  });

  it("shows the resolved language-server command and arguments", async () => {
    vi.mocked(invoke).mockResolvedValue({
      projectPath: "/repo",
      projectConfigUsed: false,
      servers: [{
        id: "typescript",
        name: "TypeScript",
        source: "user",
        extensionToLanguage: { ts: "typescript" },
        state: "ready",
        command: "/usr/local/bin/typescript-language-server",
        args: ["--stdio"],
      }],
      configErrors: [],
    });
    renderCard();

    expect(await screen.findByText("TypeScript")).toBeInTheDocument();
    expect(
      screen.getByText("/usr/local/bin/typescript-language-server --stdio"),
    ).toBeInTheDocument();
  });

  it("skips index and language-server queries for SSH projects", async () => {
    renderCard("/repo", true);

    expect(
      await screen.findByText("Code intelligence is unavailable for SSH projects."),
    ).toBeInTheDocument();
    expect(codeIntelApi.codeIntelStatus).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Rebuild index" })).toBeDisabled();
  });

  it("persists a changed symbol-index preference", async () => {
    renderCard();
    const toggle = await screen.findByRole("switch", { name: "Enable symbol index" });
    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem(CODE_INTEL_SYMBOL_INDEX_PREF_KEY)).toBe("0");
    await waitFor(() =>
      expect(codeIntelApi.codeIntelCancel).toHaveBeenCalledWith("/repo"),
    );
  });

  it("does not query or rebuild the index when symbol indexing is disabled", async () => {
    localStorage.setItem(CODE_INTEL_SYMBOL_INDEX_PREF_KEY, "0");
    renderCard();

    expect(await screen.findByRole("switch", { name: "Enable symbol index" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(codeIntelApi.codeIntelStatus).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Rebuild index" })).toBeDisabled();
  });

  it("keeps rebuild busy until the host reports building=false and refreshes status", async () => {
    let resolveReindex: (status: CodeIntelStatus) => void = () => {};
    vi.mocked(codeIntelApi.codeIntelReindex).mockReturnValue(
      new Promise((resolve) => {
        resolveReindex = resolve;
      }),
    );
    renderCard();
    const button = await screen.findByRole("button", { name: "Rebuild index" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);

    expect(screen.getByRole("button", { name: "Rebuilding index…" })).toBeDisabled();
    resolveReindex({ ...STATUS, building: false });
    await waitFor(() => expect(codeIntelApi.codeIntelStatus).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Index rebuilt successfully.")).toBeInTheDocument();
  });

  it("polls an active rebuild until the host reports completion", async () => {
    vi.mocked(codeIntelApi.codeIntelStatus)
      .mockResolvedValueOnce(STATUS)
      .mockResolvedValueOnce(STATUS);
    vi.mocked(codeIntelApi.codeIntelReindex).mockResolvedValue({
      ...STATUS,
      building: true,
    });
    renderCard();
    const button = await screen.findByRole("button", { name: "Rebuild index" });
    await waitFor(() => expect(button).toBeEnabled());
    vi.useFakeTimers();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Rebuild index" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Rebuilding index…" })).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(codeIntelApi.codeIntelStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Index rebuilt successfully.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rebuild index" })).toBeEnabled();
  });

  it("clears the rebuild polling interval when the card unmounts", async () => {
    vi.mocked(codeIntelApi.codeIntelReindex).mockResolvedValue({
      ...STATUS,
      building: true,
    });
    const view = renderCard();
    const button = await screen.findByRole("button", { name: "Rebuild index" });
    await waitFor(() => expect(button).toBeEnabled());
    vi.useFakeTimers();

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
      await Promise.resolve();
    });
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(codeIntelApi.codeIntelStatus).toHaveBeenCalledTimes(1);
  });

  it("shows a sanitized failure when rebuilding is rejected", async () => {
    vi.mocked(codeIntelApi.codeIntelReindex).mockRejectedValue(
      new Error("/private/project/source.ts: sensitive file contents"),
    );
    renderCard();
    const button = await screen.findByRole("button", { name: "Rebuild index" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);

    expect(await screen.findByText("Could not rebuild the code index.")).toBeInTheDocument();
    expect(screen.getByText("Most recent indexing error")).toBeInTheDocument();
    expect(screen.queryByText(/private\/project|sensitive file contents/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rebuild index" })).toBeEnabled();
  });

  it("does not call host commands in a browser", async () => {
    vi.mocked(hostApi.isTauri).mockReturnValue(false);
    renderCard();

    expect(await screen.findByText("Code index status is available in the desktop app.")).toBeInTheDocument();
    expect(codeIntelApi.codeIntelStatus).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Rebuild index" })).toBeDisabled();
  });

  it("shows an empty-project message without invoking the host", async () => {
    renderCard(null);

    expect(await screen.findByText("Select a project to view its code index.")).toBeInTheDocument();
    expect(codeIntelApi.codeIntelStatus).not.toHaveBeenCalled();
  });
});
