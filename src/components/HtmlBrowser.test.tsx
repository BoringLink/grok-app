/**
 * @vitest-environment jsdom
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HtmlBrowser } from "./HtmlBrowser";

const { ensureMediaEndpointMock, localPathToMediaHttpUrlMock, convertFileSrcMock } =
  vi.hoisted(() => ({
    ensureMediaEndpointMock: vi.fn(async () => ({
      baseUrl: "http://127.0.0.1:55123",
      token: "tok",
    })),
    localPathToMediaHttpUrlMock: vi.fn(
      (abs: string) =>
        `http://127.0.0.1:55123/v1/media?t=tok&p=${encodeURIComponent(abs)}`,
    ),
    convertFileSrcMock: vi.fn(() => "asset://localhost/bad"),
  }));

vi.mock("@/lib/api", () => ({
  isTauri: () => true,
}));

vi.mock("@/lib/imageSrc", () => ({
  ensureMediaEndpoint: ensureMediaEndpointMock,
  localPathToMediaHttpUrl: localPathToMediaHttpUrlMock,
}));

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: convertFileSrcMock,
}));

describe("HtmlBrowser local fetch path", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    ensureMediaEndpointMock.mockClear();
    localPathToMediaHttpUrlMock.mockClear();
    convertFileSrcMock.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders provided html without fetching", () => {
    const { container } = render(
      <HtmlBrowser title="report" html="<h1>Hello</h1>" absolutePath="/tmp/a.html" />,
    );
    expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toBe("<h1>Hello</h1>");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches fallback HTML via loopback media HTTP and never via Tauri asset protocol", async () => {
    const filePath = "/Users/me/Documents/report.html";
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      arrayBuffer: async () => new TextEncoder().encode("<p>from loopback</p>").buffer,
    });
    const { container } = render(<HtmlBrowser title="report" absolutePath={filePath} />);
    await waitFor(() => {
      expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toBe(
        "<p>from loopback</p>",
      );
    });
    expect(ensureMediaEndpointMock).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      `http://127.0.0.1:55123/v1/media?t=tok&p=${encodeURIComponent(filePath)}`,
      expect.any(Object),
    );
    expect(convertFileSrcMock).not.toHaveBeenCalled();
  });

  it("surfaces a read error instead of rendering an iframe when loopback fetch fails", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, text: async () => "" });
    render(<HtmlBrowser title="report" absolutePath="/Users/me/Documents/secret.html" />);
    await screen.findByRole("alert");
    expect(convertFileSrcMock).not.toHaveBeenCalled();
  });
});
