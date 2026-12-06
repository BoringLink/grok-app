/**
 * @vitest-environment jsdom
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";
import { CodePreview } from "./CodePreview";
import { CODE_PREVIEW_VIRTUALIZE_THRESHOLD } from "@/lib/codePreviewWindow";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const MANY_LINES = Array.from(
  { length: 160 },
  (_, i) => `const n${i} = ${i};`,
).join("\n");

/** Give the scroller a viewport and the list its rendered height in jsdom. */
function stubScrollGeometry(
  container: HTMLElement,
  lineCount: number,
): HTMLElement {
  const scroller = container.querySelector<HTMLElement>(".rp-code__scroll");
  const list = container.querySelector<HTMLElement>(".rp-code__list");
  if (!scroller || !list) throw new Error("preview scroller not mounted");
  // jsdom does not expand the `overflow` shorthand for computed styles.
  scroller.style.overflowY = "auto";
  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    value: 300,
  });
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue({
    top: 0,
    bottom: lineCount * 20,
    left: 0,
    right: 0,
    width: 400,
    height: lineCount * 20,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
  return scroller;
}

describe("CodePreview", () => {
  it("centers the focus line instead of parking it at the viewport edge", () => {
    const { container, rerender } = render(
      <CodePreview code={MANY_LINES} fileName="a.ts" focusLine={1} />,
    );
    const scroller = stubScrollGeometry(container, 160);

    rerender(<CodePreview code={MANY_LINES} fileName="a.ts" focusLine={150} />);

    // Center math: top of row 150 minus half the viewport minus half a row.
    expect(scroller.scrollTop).toBe(149 * 20 - (300 - 20) / 2);
  });

  it("drops the previous document's scroll when the tab changes", () => {
    const { container, rerender } = render(
      <CodePreview
        code={MANY_LINES}
        fileName="a.ts"
        focusLine={null}
        documentKey="tab-a"
      />,
    );
    const scroller = container.querySelector<HTMLElement>(".rp-code__scroll");
    if (!scroller) throw new Error("preview scroller not mounted");
    scroller.scrollTop = 500;

    rerender(
      <CodePreview
        code={MANY_LINES}
        fileName="b.ts"
        focusLine={null}
        documentKey="tab-b"
      />,
    );

    expect(
      container.querySelector<HTMLElement>(".rp-code__scroll")?.scrollTop,
    ).toBe(0);
  });

  it("renders every line for a short file", () => {
    render(
      <CodePreview code={"const a = 1;\nconst b = 2;\n"} fileName="a.ts" />,
    );
    expect(document.querySelectorAll("[data-line]")).toHaveLength(2);
    expect(document.querySelector(".rp-code")?.getAttribute("data-virtualized")).toBe(
      "0",
    );
  });

  it("marks every find-query occurrence in source lines", () => {
    render(
      <CodePreview
        code={"const beta = 1;\nconst gamma = 2;\nbeta();\n"}
        fileName="a.ts"
        findQuery="beta"
      />,
    );
    const hits = document.querySelectorAll(".rp-code__hit");
    expect(hits).toHaveLength(2);
    expect(hits[0]?.textContent).toBe("beta");
  });

  it("does not mount every row of a 5000-line file", () => {
    const code = Array.from(
      { length: 5000 },
      (_, i) => `const n${i} = ${i};`,
    ).join("\n");
    render(<CodePreview code={code} fileName="big.ts" />);
    const mounted = document.querySelectorAll("[data-line]").length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThan(CODE_PREVIEW_VIRTUALIZE_THRESHOLD);
    expect(document.querySelector(".rp-code")?.getAttribute("data-virtualized")).toBe(
      "1",
    );
  });
});
