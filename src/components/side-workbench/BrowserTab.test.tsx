// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";

const { prepare, external, hardReload, clearCookies, browserCall, devtoolsToggle, devtoolsState } =
  vi.hoisted(() => ({
    prepare: vi.fn(),
    external: vi.fn(),
    hardReload: vi.fn(),
    clearCookies: vi.fn(),
    browserCall: vi.fn(),
    devtoolsToggle: vi.fn(),
    devtoolsState: { open: false },
  }));
vi.mock("@/components/EmbeddedBrowser", () => ({
  EmbeddedBrowser: ({ url }: { url: string }) => (
    <div data-testid="side-browser-embed" data-url={url} />
  ),
  sideBrowserWebviewLabel: () => "resource-browser-test",
}));
vi.mock("@/hooks/useBrowserPicker", () => ({
  useBrowserPicker: () => ({ descriptor: null, notice: null }),
}));
vi.mock("@/hooks/useBrowserDevtoolsPanel", () => ({
  useBrowserDevtoolsPanel: () => ({ open: devtoolsState.open, toggle: devtoolsToggle }),
}));
vi.mock("@/lib/api", () => ({
  isTauri: () => true,
  sshBrowserPrepare: prepare,
  openExternalUrl: external,
  sideBrowserHardReload: hardReload,
  sideBrowserClearCookies: clearCookies,
  sideBrowserCall: browserCall,
}));

import { BrowserTab } from "./BrowserTab";
import { loadLocaleCatalog } from "@/i18n";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  devtoolsState.open = false;
});

describe("BrowserTab address and remote behavior", () => {
  it("selects the full address on focus", () => {
    render(<BrowserTab locale="en" tabId="test" url="https://example.com/page" />);
    const input = screen.getByTestId("side-browser-url") as HTMLInputElement;
    fireEvent.focus(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    expect(screen.getByTestId("side-browser-reload").getAttribute("aria-busy")).toBe("true");
    expect(document.querySelector(".embedded-browser__reload-spin")).toBeTruthy();
  });

  it("re-selects on the first click but keeps caret placement on later clicks", () => {
    render(<BrowserTab locale="en" tabId="select" url="https://example.com/page" />);
    const input = screen.getByTestId("side-browser-url") as HTMLInputElement;

    // 聚焦后的第一次点击：mouseup 收掉的范围要再选回来。
    fireEvent.focus(input);
    input.setSelectionRange(4, 4);
    fireEvent.click(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);

    // 已聚焦时再点击：保持用户放下的光标，否则无法改 URL 中间的一段。
    input.setSelectionRange(4, 4);
    fireEvent.click(input);
    expect(input.selectionStart).toBe(4);
    expect(input.selectionEnd).toBe(4);
  });

  it("shows an empty state and disables every toolbar action without a URL", () => {
    render(<BrowserTab locale="en" tabId="empty" />);
    const input = screen.getByTestId("side-browser-url") as HTMLInputElement;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Enter a URL");
    expect(screen.getByTestId("side-browser-empty")).toBeTruthy();
    expect(screen.queryByTestId("side-browser-embed")).toBeNull();
    const actions = document.querySelectorAll<HTMLButtonElement>(
      ".embedded-browser__bar button",
    );
    expect(actions).toHaveLength(5);
    actions.forEach((button) => {
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(hardReload).not.toHaveBeenCalled();
    expect(clearCookies).not.toHaveBeenCalled();
    expect(browserCall).not.toHaveBeenCalled();
    expect(external).not.toHaveBeenCalled();
  });

  it("localizes the address bar placeholder", async () => {
    await loadLocaleCatalog("zh");
    render(<BrowserTab locale="zh" tabId="zh" />);
    const input = screen.getByTestId("side-browser-url") as HTMLInputElement;
    expect(input.placeholder).toBe("输入网址");
  });

  it("prepares remote loopback through SSH and opens the tunneled URL externally", async () => {
    prepare.mockResolvedValue({
      ok: true,
      alias: "devbox",
      url: "http://127.0.0.1:43127",
      displayUrl: "http://localhost:5173",
      tunneled: true,
    });
    external.mockResolvedValue(undefined);
    render(
      <BrowserTab
        locale="en"
        tabId="remote"
        url="http://localhost:5173"
        sshAlias="devbox"
      />,
    );

    await waitFor(() =>
      expect(prepare).toHaveBeenCalledWith("devbox", "http://localhost:5173"),
    );
    expect(screen.getByTestId("side-browser-url")).toHaveProperty(
      "value",
      "http://localhost:5173",
    );
    await waitFor(() =>
      expect(screen.getByTestId("side-browser-embed").getAttribute("data-url")).toBe(
        "http://127.0.0.1:43127",
      ),
    );
    expect(screen.getByTestId("side-browser-ssh-tunnel").textContent).toContain(
      "devbox",
    );

    fireEvent.click(screen.getByRole("button", { name: "Open externally" }));
    await waitFor(() => expect(external).toHaveBeenCalledWith("http://127.0.0.1:43127"));
  });

  it("automatically clears cookie result notices", async () => {
    clearCookies.mockResolvedValue({ cleared: true, scope: "cookies" });
    vi.useFakeTimers();
    render(<BrowserTab locale="en" tabId="cookies" url="https://example.com" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Clear cookies" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Cookies cleared")).toBeTruthy();
    act(() => vi.advanceTimersByTime(4200));
    expect(screen.queryByText("Cookies cleared")).toBeNull();
  });

  it("reloads without announcing it", async () => {
    hardReload.mockResolvedValue(undefined);
    render(<BrowserTab locale="en" tabId="reload" url="https://example.com" />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("side-browser-reload"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hardReload).toHaveBeenCalledWith("resource-browser-test");
    // 刷新本身在页面上足够明显：成功时不弹任何状态行，失败才提示。
    expect(document.querySelector(".sw-terminal__notice")).toBeNull();
  });

  it("mirrors the page-owned devtools panel state on the toolbar button", async () => {
    devtoolsState.open = true;
    devtoolsToggle.mockResolvedValue(null);
    render(<BrowserTab locale="en" tabId="devtools" url="https://example.com" />);
    const button = screen.getByRole("button", { name: "DevTools panel" });
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.className).toContain("is-on");
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(devtoolsToggle).toHaveBeenCalledTimes(1);
  });
});
