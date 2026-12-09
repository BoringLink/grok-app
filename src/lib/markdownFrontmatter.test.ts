import { describe, expect, it } from "vitest";
import { splitMarkdownFrontmatter } from "./markdownFrontmatter";

describe("splitMarkdownFrontmatter", () => {
  it("recognizes a leading YAML block and keeps the body intact", () => {
    const source = "---\nname: demo\ndescription: A demo skill\n---\n# Title\n";
    const result = splitMarkdownFrontmatter(source);
    expect(result.consumedLines).toBe(4);
    expect(result.body).toBe("# Title\n");
    expect(result.frontmatter?.raw).toBe("name: demo\ndescription: A demo skill");
    expect(result.frontmatter?.entries).toEqual([
      { key: "name", kind: "scalar", value: "demo" },
      { key: "description", kind: "scalar", value: "A demo skill" },
    ]);
  });

  it("parses block lists, inline lists and quoted scalars", () => {
    const source = [
      "---",
      "title: 'Hello: world'",
      "tags: [alpha, \"beta\"]",
      "tools:",
      "  - Read",
      "  - Write",
      "notes: |",
      "  line one",
      "  line two",
      "---",
      "body",
    ].join("\n");
    const { frontmatter } = splitMarkdownFrontmatter(source);
    expect(frontmatter?.entries).toEqual([
      { key: "title", kind: "scalar", value: "Hello: world" },
      { key: "tags", kind: "list", items: ["alpha", "beta"] },
      { key: "tools", kind: "list", items: ["Read", "Write"] },
      { key: "notes", kind: "block", lines: ["line one", "line two"] },
    ]);
  });

  it("accepts a closing ... delimiter and a BOM", () => {
    const result = splitMarkdownFrontmatter("\uFEFF---\nkey: value\n...\ntext");
    expect(result.frontmatter?.entries).toEqual([
      { key: "key", kind: "scalar", value: "value" },
    ]);
    expect(result.body).toBe("text");
  });

  it("leaves a leading thematic break alone", () => {
    const source = "---\n\nSome intro paragraph.\n\n---\n\nMore text";
    const result = splitMarkdownFrontmatter(source);
    expect(result.frontmatter).toBeNull();
    expect(result.body).toBe(source);
    expect(result.consumedLines).toBe(0);
  });

  it("ignores an unclosed block", () => {
    const source = "---\nname: demo\n# Title";
    expect(splitMarkdownFrontmatter(source).frontmatter).toBeNull();
  });

  it("ignores a block that is not at the top of the document", () => {
    const source = "# Title\n\n---\nname: demo\n---\n";
    expect(splitMarkdownFrontmatter(source).frontmatter).toBeNull();
  });

  it("ignores a delimiter block without any key line", () => {
    const source = "---\njust prose\n---\nbody";
    expect(splitMarkdownFrontmatter(source).frontmatter).toBeNull();
  });

  it("handles empty input", () => {
    expect(splitMarkdownFrontmatter("")).toEqual({
      frontmatter: null,
      body: "",
      consumedLines: 0,
    });
    expect(splitMarkdownFrontmatter(null).frontmatter).toBeNull();
  });
});
