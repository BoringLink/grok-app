import { describe, expect, it } from "vitest";
import { updateBrowserTabMetadata } from "./SideWorkbench";
import { emptySideWorkbenchState, openSideTab } from "@/lib/sideWorkbench";

describe("updateBrowserTabMetadata", () => {
  it("updates the browser tab immutably", () => {
    const original = openSideTab(emptySideWorkbenchState(), "browser", {
      id: "browser-1",
      name: "Browser tab",
    });
    const originalTab = original.tabs[0];
    const updated = updateBrowserTabMetadata(
      original,
      "browser-1",
      "https://example.com",
      "Example",
    );

    expect(updated).not.toBe(original);
    expect(updated.tabs).not.toBe(original.tabs);
    expect(updated.tabs[0]).not.toBe(originalTab);
    expect(original.tabs[0]).toEqual({
      id: "browser-1",
      kind: "browser",
      name: "Browser tab",
    });
    expect(updated.tabs[0]).toMatchObject({
      url: "https://example.com",
      title: "Example",
      name: "Example",
    });
  });
});
