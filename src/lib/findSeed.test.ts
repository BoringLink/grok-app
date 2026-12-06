/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import {
  FIND_SEED_MAX_LENGTH,
  findSeedFromDomSelection,
  findSeedFromSelection,
} from "@/lib/findSeed";

describe("findSeedFromSelection", () => {
  it("keeps a single-line literal and trims surrounding whitespace", () => {
    expect(findSeedFromSelection("  sharedTarget \n")).toBe("sharedTarget");
    expect(findSeedFromSelection("beta")).toBe("beta");
  });

  it("returns an empty query for blank, missing, or multi-line selections", () => {
    expect(findSeedFromSelection("")).toBe("");
    expect(findSeedFromSelection("   \n\t")).toBe("");
    expect(findSeedFromSelection(null)).toBe("");
    expect(findSeedFromSelection(undefined)).toBe("");
    expect(findSeedFromSelection("alpha\nbeta")).toBe("");
    expect(findSeedFromSelection("alpha\r\nbeta")).toBe("");
  });

  it("skips selections too long to be a meaningful literal", () => {
    expect(findSeedFromSelection("x".repeat(FIND_SEED_MAX_LENGTH))).toBe(
      "x".repeat(FIND_SEED_MAX_LENGTH),
    );
    expect(findSeedFromSelection("x".repeat(FIND_SEED_MAX_LENGTH + 1))).toBe(
      "",
    );
  });
});

describe("findSeedFromDomSelection", () => {
  function selectInside(root: HTMLElement, text: string, offset: number) {
    const node = document.createTextNode(text);
    root.appendChild(node);
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, offset);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return selection;
  }

  it("reads a selection whose ends are inside the preview root", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const selection = selectInside(root, "sharedTarget and more", 12);

    expect(findSeedFromDomSelection(selection, root)).toBe("sharedTarget");
    root.remove();
  });

  it("ignores a selection that starts outside the root", () => {
    const root = document.createElement("div");
    const outside = document.createElement("p");
    outside.textContent = "sidebar";
    document.body.append(root, outside);
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.setStart(outside.firstChild!, 0);
    range.setEnd(outside.firstChild!, 7);
    selection.removeAllRanges();
    selection.addRange(range);

    expect(findSeedFromDomSelection(selection, root)).toBe("");
    outside.remove();
    root.remove();
  });

  it("ignores collapsed and multi-line selections", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const first = document.createElement("p");
    const second = document.createElement("p");
    first.textContent = "alpha";
    second.textContent = "beta";
    root.append(first, second);

    const selection = window.getSelection()!;
    selection.removeAllRanges();
    const collapsed = document.createRange();
    collapsed.setStart(first.firstChild!, 2);
    collapsed.collapse(true);
    selection.addRange(collapsed);
    expect(findSeedFromDomSelection(selection, root)).toBe("");

    // jsdom joins block text without a newline, so feed the cross-block text
    // shape browsers actually produce for this branch.
    expect(
      findSeedFromDomSelection(
        {
          anchorNode: first.firstChild,
          focusNode: second.firstChild,
          isCollapsed: false,
          toString: () => "alpha\nbeta",
        },
        root,
      ),
    ).toBe("");

    root.remove();
  });
});
