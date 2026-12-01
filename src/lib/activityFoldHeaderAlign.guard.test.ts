/**
 * 回归护栏：折叠后的活动行（「工作了 …」「思考了 / 思考中 …」）必须与同一轮里
 * 折叠成单行的工具行共用首行几何。
 *
 * 一次折叠的行用 `.grok-act__icon-col` 的 3px 内边距放图标、用
 * `.grok-act__main` 的 2px 内边距放首行文字；二次折叠的头部
 * （`.grok-act__header` / `.grok-thought__header`）曾经把图标和文字都垂直居中
 * 在行盒里，于是图标和旁边单行工具行对不上。
 *
 * 这些是样式层不变量，组件测试断言不到；沿用仓库既有的 CSS guard 范式
 * （见 composerMarkdownStyles.guard.test.ts）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  join(__dirname, "../components/lobe-chat/lobe-chat.part2.css"),
  "utf8",
);

function ruleBody(selector: string): string | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))?.[1];
}

describe("folded activity header alignment", () => {
  it("anchors the folded headers to the first line instead of centring them", () => {
    for (const selector of [".grok-act__header", ".grok-thought__header"]) {
      const body = ruleBody(selector);
      expect(body, `${selector} rule`).toBeTruthy();
      expect(body).toMatch(/align-items:\s*flex-start/);
      expect(body).toMatch(/line-height:\s*1\.4\b/);
    }
  });

  it("reuses the step row's icon offset and first-line padding", () => {
    // 单行工具行：图标 3px 内边距 + 首行 2px 内边距
    expect(ruleBody(".grok-act__icon-col")).toMatch(
      /padding-top:\s*var\(--grok-act-icon-pad,\s*3px\)/,
    );
    expect(ruleBody(".grok-act__main")).toMatch(
      /padding:\s*2px 0 10px/,
    );

    for (const selector of [".grok-act__header-icon", ".grok-thought__icon"]) {
      const body = ruleBody(selector);
      expect(body, `${selector} rule`).toBeTruthy();
      expect(body).toMatch(/margin-top:\s*3px/);
    }
    for (const selector of [".grok-act__header-text", ".grok-thought__label"]) {
      const body = ruleBody(selector);
      expect(body, `${selector} rule`).toBeTruthy();
      expect(body).toMatch(/padding-top:\s*2px/);
    }
  });

  it("centres the fold carets on the first text line, not on the icon column", () => {
    for (const selector of [".grok-act__header-caret", ".grok-thought__caret"]) {
      const body = ruleBody(selector);
      expect(body, `${selector} rule`).toBeTruthy();
      expect(body).toMatch(/align-self:\s*flex-start/);
      expect(body).toMatch(/height:\s*12px/);
    }
  });
});
