/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";
import { CodePreview } from "./CodePreview";
import { CODE_PREVIEW_VIRTUALIZE_THRESHOLD } from "@/lib/codePreviewWindow";

afterEach(cleanup);

describe("CodePreview", () => {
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

  it("underlines the hovered identifier while the modifier is held", () => {
    render(
      <CodePreview
        code={"const value = 1;\n"}
        fileName="a.ts"
        codeIntelEnabled
        onRequestDefinition={() => {}}
      />,
    );
    const line = document.querySelector<HTMLElement>(".rp-code__line")!;
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let text: Text | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if ((node.textContent ?? "").includes("value")) {
        text = node as Text;
        break;
      }
    }
    const caret = document.createRange();
    caret.setStart(text!, 2);
    caret.collapse(true);
    Object.defineProperty(document, "caretRangeFromPoint", {
      configurable: true,
      value: () => caret,
    });
    vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([
      {
        left: 10,
        top: 0,
        right: 42,
        bottom: 16,
        width: 32,
        height: 16,
        x: 10,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect,
    ] as unknown as DOMRectList);

    fireEvent.keyDown(window, { key: "Control" });
    fireEvent.mouseMove(document.querySelector(".rp-code")!, {
      clientX: 20,
      clientY: 8,
    });

    const row = document.querySelector<HTMLElement>(".rp-code__row")!;
    expect(row.classList.contains("is-link")).toBe(true);
    const mark = row.querySelector<HTMLElement>(".rp-code__link-mark");
    expect(mark).not.toBeNull();
    expect(mark?.style.width).toBe("32px");

    fireEvent.keyUp(window, { key: "Control" });
    expect(row.classList.contains("is-link")).toBe(false);
    expect(row.querySelector(".rp-code__link-mark")).toBeNull();
    vi.restoreAllMocks();
  });
});
