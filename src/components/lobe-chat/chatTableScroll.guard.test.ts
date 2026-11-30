import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// WKWebView（Safari 引擎）的 flex 子项默认 min-width: auto，宽表格会把
// .chat-md--answer 撑出阅读列，表格容器的 overflow-x: auto 失去可滚动区域，
// 表现为悬停表格横向滚动失效。该 guard 防止相关规则被移除。
const part1b = readFileSync(join(__dirname, "lobe-chat.part1b.css"), "utf8");
const part2 = readFileSync(join(__dirname, "lobe-chat.part2.css"), "utf8");

function ruleBody(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} rule missing`).toBeGreaterThan(-1);
  const end = css.indexOf("}", start);
  return css.slice(start, end);
}

describe("chat markdown answer width clamp", () => {
  it("chat-md--answer keeps min-width: 0 for WKWebView flex shrink", () => {
    const body = ruleBody(part2, ".chat-md--answer");
    expect(body).toMatch(/min-width:\s*0;/);
  });

  it("table wrap stays a horizontal scrollport", () => {
    const body = ruleBody(part1b, ".chat-md__table-wrap");
    expect(body).toMatch(/overflow-x:\s*auto;/);
    expect(body).toMatch(/max-width:\s*100%;/);
  });
});
