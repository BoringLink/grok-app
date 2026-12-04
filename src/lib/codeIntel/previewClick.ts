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
  return rangeForOffsets(line, target, target + 1, { collapseAtEnd: true });
}

/**
 * Identifier boundaries around a 1-based column, as 0-based text offsets.
 * Returns null when the column sits outside any identifier so the hover mark
 * only appears over jumpable-looking text.
 */
export function wordOffsetsAt(
  text: string,
  column: number,
): { start: number; end: number } | null {
  if (!text) return null;
  const isWord = (char: string) => /[$_\p{L}\p{N}]/u.test(char);
  const index = Math.min(Math.max(column - 1, 0), text.length - 1);
  let probe = index;
  if (!isWord(text[probe] ?? "")) {
    // The pointer usually lands between glyphs; accept the word just before.
    if (probe > 0 && isWord(text[probe - 1] ?? "")) probe -= 1;
    else return null;
  }
  let start = probe;
  while (start > 0 && isWord(text[start - 1] ?? "")) start -= 1;
  let end = probe + 1;
  while (end < text.length && isWord(text[end] ?? "")) end += 1;
  return { start, end };
}

/**
 * Range spanning 0-based text offsets across the line's nested highlight spans.
 * `collapseAtEnd` keeps a caret-style collapsed range at the line end instead of
 * returning null (the edit-mark path wants a zero-width anchor).
 */
export function rangeForOffsets(
  line: HTMLElement,
  start: number,
  end: number,
  options: { collapseAtEnd?: boolean } = {},
): Range | null {
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let total = 0;
  let startNode: Node | null = null;
  let startOffset = 0;
  let endNode: Node | null = null;
  let endOffset = 0;
  let lastNode: Node | null = null;
  let lastLength = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = textLength(node);
    if (!startNode && start < total + length) {
      startNode = node;
      startOffset = start - total;
    }
    if (!endNode && end <= total + length) {
      endNode = node;
      endOffset = Math.min(length, end - total);
    }
    lastNode = node;
    lastLength = length;
    total += length;
  }
  if (startNode && endNode) {
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    return range;
  }
  if (options.collapseAtEnd && lastNode && start === total) {
    const range = document.createRange();
    range.setStart(lastNode, lastLength);
    range.collapse(true);
    return range;
  }
  return null;
}
