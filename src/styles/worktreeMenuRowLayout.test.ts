/**
 * Branch menu row layout: a row's meta must clip instead of holding its full
 * width next to the row name. These are source-level assertions — jsdom has no
 * layout, so the widths themselves are measured in the browser.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = dirname(fileURLToPath(import.meta.url));

function readCss(name: string): string {
  return readFileSync(join(dir, name), "utf8");
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Top-level `selector { … }` bodies. Skips at-rules, comments, and nested blocks. */
function ruleBodies(css: string, selector: string): string[] {
  const bodies: string[] = [];
  const re = /(?:^|\n)([^{}@\n][^{}]*)\{([^}]*)\}/g;
  for (const match of stripComments(css).matchAll(re)) {
    const selectors = match[1]!.split(",").map((part) => part.trim());
    if (selectors.includes(selector)) bodies.push(match[2]!);
  }
  return bodies;
}

const css = ["chat.part1.css", "chat.part2.css", "chat.part3.css"]
  .map(readCss)
  .join("\n");

const ROW_META = ".cwm__item-meta";

describe("branch menu row layout", () => {
  it("clips row meta instead of letting it hold its full width", () => {
    const body = ruleBodies(css, ROW_META).join("\n");
    expect(body).not.toBe("");
    expect(body).not.toMatch(/flex-shrink\s*:\s*0/);
    expect(body).toMatch(/min-width\s*:\s*0/);
    expect(body).toMatch(/overflow\s*:\s*hidden/);
    expect(body).toMatch(/text-overflow\s*:\s*ellipsis/);
  });
});
