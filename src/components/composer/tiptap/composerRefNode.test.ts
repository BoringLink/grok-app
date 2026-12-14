// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { RefTokenNode } from "./composerRefNode";

describe("element ref chip node view", () => {
  it("renders the editor attachment classes and component label", () => {
    const createNodeView = RefTokenNode.config.addNodeView as () => (
      props: { node: { attrs: Record<string, unknown> } },
    ) => { dom: HTMLElement };
    const { dom } = createNodeView()({
      node: {
        attrs: {
          kind: "el",
          value: JSON.stringify({ v: 1, componentName: "ProductCard" }),
        },
      },
    });
    expect(dom.classList.contains("file-path-card--editor")).toBe(true);
    expect(dom.classList.contains("file-path-card--el")).toBe(true);
    expect(dom.querySelector(".file-path-card__name")?.textContent).toBe("ProductCard");
    expect(dom.title).toContain('"componentName":"ProductCard"');
  });
});
