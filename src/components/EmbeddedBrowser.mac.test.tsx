// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";

const mocks = vi.hoisted(() => ({
  create: vi.fn(async () => undefined),
  installDownloadHook: vi.fn(async () => undefined),
  setBounds: vi.fn(async () => undefined),
  setVisible: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  navigate: vi.fn(async () => undefined),
  reload: vi.fn(async () => undefined),
  evaluate: vi.fn(async () => "complete"),
}));
vi.mock("@/lib/appPlatform", () => ({ detectAppPlatform: () => "mac" }));
vi.mock("@/lib/api", () => ({
  isTauri: () => true,
  sideBrowserCreate: mocks.create,
  sideBrowserInstallDownloadHook: mocks.installDownloadHook,
  sideBrowserSetBounds: mocks.setBounds,
  sideBrowserSetVisible: mocks.setVisible,
  sideBrowserClose: mocks.close,
  sideBrowserNavigate: mocks.navigate,
  sideBrowserReload: mocks.reload,
  sideBrowserEval: mocks.evaluate,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => undefined),
}));
import { EmbeddedBrowser } from "./EmbeddedBrowser";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("EmbeddedBrowser on macOS", () => {
  it("does not invoke the unavailable download hook command", async () => {
    render(<EmbeddedBrowser url="https://example.com" instanceId="mac" />);

    await waitFor(() => expect(mocks.create).toHaveBeenCalled());
    await new Promise((resolve) => window.setTimeout(resolve, 600));
    expect(mocks.installDownloadHook).not.toHaveBeenCalled();
  });
});
