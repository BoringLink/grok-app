/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import {
  columnFromPoint,
  lineElementFromNode,
  rangeAtColumn,
  rangeForOffsets,
  wordOffsetsAt,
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

describe("preview word hover", () => {
  it("finds the identifier around a column inside it", () => {
    // "  return sharedTarget();"
    expect(wordOffsetsAt("  return sharedTarget();", 12)).toEqual({
      start: 9,
      end: 21,
    });
  });

  it("accepts the word just before a boundary column", () => {
    expect(wordOffsetsAt("const value = 1;", 7)).toEqual({ start: 6, end: 11 });
    // caretRangeFromPoint often lands after the hovered glyph's last char.
    expect(wordOffsetsAt("const value = 1;", 6)).toEqual({ start: 0, end: 5 });
  });

  it("returns null on punctuation and empty lines", () => {
    expect(wordOffsetsAt("value = 1", 7)).toBeNull();
    expect(wordOffsetsAt("", 1)).toBeNull();
  });

  it("keeps unicode identifiers intact", () => {
    expect(wordOffsetsAt("const 变量 = 1;", 8)).toEqual({ start: 6, end: 8 });
  });

  it("spans highlight spans for the hovered identifier range", () => {
    const line = buildLine('const <span class="hljs-string">value</span> = 1;');

    const range = rangeForOffsets(line, 6, 11);

    expect(range?.toString()).toBe("value");
    line.parentElement?.remove();
  });
});
