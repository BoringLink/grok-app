/**
 * @vitest-environment jsdom
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "@/test/jsdomStubs";
import { MarkdownPreview } from "./MarkdownPreview";
import { MARKDOWN_PREVIEW_VIRTUALIZE_THRESHOLD } from "@/lib/markdownPreviewWindow";

afterEach(cleanup);

describe("MarkdownPreview", () => {
  it("renders a short file as one markdown tree", () => {
    render(<MarkdownPreview>{"# Hi\n\nHello"}</MarkdownPreview>);
    expect(document.querySelectorAll(".md-body")).toHaveLength(1);
    expect(document.querySelector("[data-virtualized]")).toBeNull();
  });

  it("renders a YAML frontmatter header as a panel above the body", () => {
    render(
      <MarkdownPreview>
        {"---\nname: demo\ntags:\n  - alpha\n  - beta\n---\n# Hi\n"}
      </MarkdownPreview>,
    );
    const panel = document.querySelector("[data-testid='md-frontmatter']");
    expect(panel).not.toBeNull();
    expect(panel?.querySelectorAll("[data-frontmatter-key]")).toHaveLength(2);
    expect(panel?.textContent).toContain("demo");
    expect(panel?.querySelectorAll(".md-frontmatter__chip")).toHaveLength(2);
    // 正文不再把分隔线渲染成 hr，也不再出现 frontmatter 原文。
    expect(document.querySelectorAll(".md-body hr")).toHaveLength(0);
    expect(document.querySelector(".md-body")?.textContent).toBe("Hi");
  });

  it("stacks long values and marks identifier-like values", () => {
    const long = `description: ${"x".repeat(120)}\n`;
    render(
      <MarkdownPreview>
        {`---\nname: demo\n${long}---\n# Hi\n`}
      </MarkdownPreview>,
    );
    const rows = document.querySelectorAll("[data-frontmatter-key]");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.className).not.toContain("is-stacked");
    expect(rows[0]?.querySelector(".md-frontmatter__scalar")?.className).toContain(
      "is-token",
    );
    expect(rows[1]?.className).toContain("is-stacked");
    expect(rows[1]?.querySelector(".md-frontmatter__scalar")?.className).not.toContain(
      "is-token",
    );
  });

  it("keeps a leading thematic break as markdown", () => {
    render(<MarkdownPreview>{"---\n\nIntro\n\n---\n\nMore"}</MarkdownPreview>);
    expect(document.querySelector("[data-testid='md-frontmatter']")).toBeNull();
    expect(document.querySelectorAll(".md-body hr").length).toBeGreaterThan(0);
  });

  it("does not mount every section of a 5000-line file", () => {
    const chunks: string[] = [];
    for (let i = 0; i < 500; i++) {
      chunks.push(`# H${i}\n${"x\n".repeat(9)}`);
    }
    const text = chunks.join("");
    expect(text.split("\n").length).toBeGreaterThan(
      MARKDOWN_PREVIEW_VIRTUALIZE_THRESHOLD,
    );
    render(<MarkdownPreview>{text}</MarkdownPreview>);
    const mounted = document.querySelectorAll("[data-md-section]").length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThan(MARKDOWN_PREVIEW_VIRTUALIZE_THRESHOLD);
    expect(
      document.querySelector(".md-preview")?.getAttribute("data-virtualized"),
    ).toBe("1");
  });

  it("keeps windowing and the frontmatter panel for a long file", () => {
    const chunks: string[] = ["---\nname: demo\n---\n"];
    for (let i = 0; i < 300; i++) {
      chunks.push(`# H${i}\n${"x\n".repeat(9)}`);
    }
    render(<MarkdownPreview>{chunks.join("")}</MarkdownPreview>);
    expect(document.querySelector("[data-testid='md-frontmatter']")).not.toBeNull();
    expect(
      document.querySelector(".md-preview")?.getAttribute("data-virtualized"),
    ).toBe("1");
    const mounted = document.querySelectorAll("[data-md-section]").length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThan(MARKDOWN_PREVIEW_VIRTUALIZE_THRESHOLD);
  });
});
