/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import {
  columnFromPoint,
  lineElementFromNode,
  rangeAtColumn,
} from "./previewClick";

function buildLine(html: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "rp-code__row";
  row.dataset.line = "4";
  const line = document.createElement("span");
  line.className = "rp-code__line";
  line.innerHTML = html;
  row.appendChild(line);
  document.body.appendChild(row);
  return line;
}

function textNodeAt(line: HTMLElement, index: number): Text {
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
  }
  return nodes[index]!;
}

describe("previewClick", () => {
  it("finds the rendered line from a nested text node", () => {
    const line = buildLine('const <span class="hljs-string">x</span> = 1;');
    const text = textNodeAt(line, 1);

    expect(lineElementFromNode(text)).toBe(line);
    expect(lineElementFromNode(document.body)).toBeNull();
    line.parentElement?.remove();
  });

  it("counts UTF-16 columns across nested spans", () => {
    const line = buildLine('const <span class="hljs-string">x</span> = 1;');
    const second = textNodeAt(line, 1);

    // "const " (6) + offset inside the span + 1
    expect(columnFromPoint(line, { node: second, offset: 0 })).toBe(7);
    expect(columnFromPoint(line, { node: second, offset: 1 })).toBe(8);
    line.parentElement?.remove();
  });

  it("handles surrogate pairs as two UTF-16 columns", () => {
    const line = buildLine("a😀b");
    const text = textNodeAt(line, 0);

    expect(columnFromPoint(line, { node: text, offset: 1 })).toBe(2);
    expect(columnFromPoint(line, { node: text, offset: 3 })).toBe(4);
    line.parentElement?.remove();
  });

  it("builds a range at the requested column", () => {
    const line = buildLine('const <span class="hljs-string">x</span> = 1;');

    const range = rangeAtColumn(line, 7);

    expect(range?.startContainer.textContent).toBe("x");
    expect(range?.startOffset).toBe(0);
    line.parentElement?.remove();
  });

  it("returns null past the end of the rendered line", () => {
    const line = buildLine("ab");

    expect(rangeAtColumn(line, 99)).toBeNull();
    line.parentElement?.remove();
  });
});
