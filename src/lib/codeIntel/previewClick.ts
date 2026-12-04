/**
 * Map a pointer position inside the read-only code preview to a 1-based
 * line/column. The preview is highlighted HTML, so offsets are read from the
 * DOM text nodes rather than from a syntax tree.
 */

export type CaretPoint = { node: Node; offset: number };

type CaretDocument = Document & {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

export function caretFromPoint(x: number, y: number): CaretPoint | null {
  if (typeof document === "undefined") return null;
  const doc = document as CaretDocument;
  if (doc.caretRangeFromPoint) {
    const range = doc.caretRangeFromPoint(x, y);
    if (range) return { node: range.startContainer, offset: range.startOffset };
  }
  if (typeof doc.caretPositionFromPoint === "function") {
    const position = doc.caretPositionFromPoint(x, y);
    if (position) return { node: position.offsetNode, offset: position.offset };
  }
  return null;
}

/** Walk up from a caret node to the `.rp-code__line` element. */
export function lineElementFromNode(node: Node | null): HTMLElement | null {
  let element: HTMLElement | null =
    node && node.nodeType === Node.TEXT_NODE
      ? node.parentElement
      : (node as HTMLElement | null);
  while (element && !element.classList.contains("rp-code__line")) {
    element = element.parentElement;
  }
  return element;
}

function textLength(node: Node): number {
  return node.textContent?.length ?? 0;
}

/** 1-based UTF-16 column of `point` within the rendered line. */
export function columnFromPoint(line: HTMLElement, point: CaretPoint): number {
  if (point.node === line) {
    let total = 0;
    for (let index = 0; index < point.offset; index += 1) {
      total += textLength(line.childNodes[index] ?? line);
    }
    return total + 1;
  }
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let total = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node === point.node) return total + point.offset + 1;
    total += textLength(node);
  }
  return total + 1;
}

/** Range covering the character at a 1-based column, for caret placement. */
export function rangeAtColumn(line: HTMLElement, column: number): Range | null {
  const target = Math.max(0, column - 1);
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let total = 0;
  let lastNode: Node | null = null;
  let lastLength = 0;
  // Manual walk: Range offsets must be resolved per text node.
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = textLength(node);
    // Strict `<` keeps a boundary at the end of one span and the start of the
    // next anchored to the next character.
    if (target < total + length) {
      const offset = target - total;
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, Math.min(length, offset + 1));
      return range;
    }
    lastNode = node;
    lastLength = length;
    total += length;
  }
  if (lastNode && target === total) {
    const range = document.createRange();
    range.setStart(lastNode, lastLength);
    range.collapse(true);
    return range;
  }
  return null;
}
