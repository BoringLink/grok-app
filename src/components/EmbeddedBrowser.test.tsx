// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";

const mocks = vi.hoisted(() => ({
  tauriEnabled: { value: true },
  create: vi.fn(async () => undefined),
  installDownloadHook: vi.fn(async () => undefined),
  setBounds: vi.fn(async () => undefined),
  setVisible: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  navigate: vi.fn(async () => undefined),
  reload: vi.fn(async () => undefined),
  evaluate: vi.fn(async () => "complete"),
}));
vi.mock("@/lib/appPlatform", () => ({ detectAppPlatform: () => "linux" }));
vi.mock("@/lib/api", () => ({
  isTauri: () => mocks.tauriEnabled.value,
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
  mocks.tauriEnabled.value = true;
});

describe("EmbeddedBrowser", () => {
  it("renders without creating the native WebView", () => {
    render(<EmbeddedBrowser url="" instanceId="empty" />);
    expect(screen.getByTestId("side-browser-empty")).toBeTruthy();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("installs the download hook on non-macOS hosts", async () => {
    render(<EmbeddedBrowser url="https://example.com" instanceId="linux" />);

    await waitFor(() => expect(mocks.installDownloadHook).toHaveBeenCalledWith(
      "resource-browser-linux",
    ));
  });

  it("keeps the iframe fallback outside Tauri", () => {
    mocks.tauriEnabled.value = false;
    const { container } = render(
      <EmbeddedBrowser url="https://example.com" instanceId="preview" />,
    );

    expect(container.querySelector("iframe")?.getAttribute("src")).toBe(
      "https://example.com",
    );
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.installDownloadHook).not.toHaveBeenCalled();
  });
});
