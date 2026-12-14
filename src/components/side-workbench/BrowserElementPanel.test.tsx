// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";

const { insertBrowserElementChip } = vi.hoisted(() => ({
  insertBrowserElementChip: vi.fn(() => ({ inserted: "chip" as const })),
}));
vi.mock("@/lib/sideBrowser/elementChip", () => ({ insertBrowserElementChip }));

import type { BrowserElementDescriptor } from "@/lib/sideBrowser/types";
import { BrowserElementPanel } from "./BrowserElementPanel";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const descriptor: BrowserElementDescriptor = {
  v: 1,
  componentName: "ReactComponent",
  tag: "div",
  cssPath: "div > img",
  rect: { x: 0, y: 0, w: 10, h: 10 },
  dpr: 1,
  url: "http://localhost:5173/",
};

describe("BrowserElementPanel", () => {
  it("adds the selected element to the input as a chip", () => {
    const onNotice = vi.fn();
    render(
      <BrowserElementPanel locale="en" descriptor={descriptor} onNotice={onNotice} />,
    );

    expect(screen.getByText("ReactComponent")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add to input" }));
    expect(insertBrowserElementChip).toHaveBeenCalledWith(descriptor);
    expect(onNotice).toHaveBeenCalledWith("Element chip added to the input");
  });

  it("shows the picker hint while nothing is selected", () => {
    render(
      <BrowserElementPanel locale="en" descriptor={null} onNotice={vi.fn()} />,
    );

    expect(screen.getByText("Click an element on the page to inspect it")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add to input" })).toBeNull();
  });

  it("carries no framework DevTools controls", () => {
    render(
      <BrowserElementPanel locale="en" descriptor={descriptor} onNotice={vi.fn()} />,
    );

    // 框架 DevTools 由 Agent 注册，面板不再探测端点或提供 Connect。
    expect(screen.queryByRole("button", { name: "Check framework tools" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });
});
