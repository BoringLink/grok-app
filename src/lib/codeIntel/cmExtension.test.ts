import { describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { StreamLanguage } from "@codemirror/language";
import { go as goMode } from "@codemirror/legacy-modes/mode/go";
import { rust as rustMode } from "@codemirror/legacy-modes/mode/rust";
import { codeIntelHoverRequest, codeIntelRequestAt, linkableWordAt } from "./cmExtension";

function stateOf(doc: string): EditorState {
  return EditorState.create({ doc });
}

function jsStateOf(doc: string): EditorState {
  return EditorState.create({ doc, extensions: [javascript({ typescript: true })] });
}

describe("codeIntelRequestAt", () => {
  it("returns a 1-based line/column and the identifier under the offset", () => {
    const state = stateOf("const alpha = 1;\nbeta()");

    expect(codeIntelRequestAt(state, 8)).toEqual({
      line: 1,
      column: 9,
      text: "alpha",
    });
  });

  it("maps positions on later lines", () => {
    const state = stateOf("const alpha = 1;\nbeta()");

    expect(codeIntelRequestAt(state, 20)).toEqual({
      line: 2,
      column: 4,
      text: "beta",
    });
  });

  it("returns empty text outside an identifier", () => {
    const state = stateOf("()");

    expect(codeIntelRequestAt(state, 1).text).toBe("");
  });

  it("clamps offsets outside the document", () => {
    const state = stateOf("abc");

    expect(codeIntelRequestAt(state, -10)).toEqual({
      line: 1,
      column: 1,
      text: "abc",
    });
    expect(codeIntelRequestAt(state, 999).line).toBe(1);
  });
});

describe("linkableWordAt", () => {
  const doc = "const alpha = 'alpha';\n// alpha note\nbeta(alpha);";
  // Offsets of each occurrence, in document order.
  const offsets = [...doc.matchAll(/alpha|beta|const|note/g)].map((match) => ({
    text: match[0],
    from: match.index ?? 0,
  }));

  it("returns the identifier under the pointer", () => {
    const state = jsStateOf(doc);
    const beta = offsets.find((entry) => entry.text === "beta")!;
    const firstAlpha = offsets.find((entry) => entry.text === "alpha")!;

    expect(linkableWordAt(state, beta.from + 1)).toEqual({
      from: beta.from,
      to: beta.from + 4,
    });
    expect(linkableWordAt(state, firstAlpha.from + 1)).toEqual({
      from: firstAlpha.from,
      to: firstAlpha.from + 5,
    });
  });

  it("skips keywords, strings, and comments", () => {
    const state = jsStateOf(doc);
    const keyword = offsets.find((entry) => entry.text === "const")!;
    const inString = offsets.filter((entry) => entry.text === "alpha")[1]!;
    const inComment = offsets.filter((entry) => entry.text === "alpha")[2]!;

    expect(linkableWordAt(state, keyword.from + 1)).toBeNull();
    expect(linkableWordAt(state, inString.from + 1)).toBeNull();
    expect(linkableWordAt(state, inComment.from + 1)).toBeNull();
  });

  it("returns null outside an identifier", () => {
    const state = jsStateOf(doc);
    expect(linkableWordAt(state, doc.indexOf(" = ") + 1)).toBeNull();
    expect(linkableWordAt(state, doc.indexOf(";"))).toBeNull();
  });

  it("keeps identifiers linkable in plain text", () => {
    expect(linkableWordAt(stateOf("alpha beta"), 1)).toEqual({ from: 0, to: 5 });
  });

  it("skips predeclared types but keeps project type references", () => {
    const doc = "interface Port { name: string }\nconst port: Port = load();";
    const state = jsStateOf(doc);

    expect(linkableWordAt(state, doc.indexOf("string") + 1, "typescript")).toBeNull();
    expect(linkableWordAt(state, doc.indexOf("Port") + 1, "typescript")).toEqual({
      from: doc.indexOf("Port"),
      to: doc.indexOf("Port") + 4,
    });
    // Without a language id the word stays linkable (plain-text preview).
    expect(linkableWordAt(state, doc.indexOf("string") + 1)).not.toBeNull();
  });

  it("skips predeclared types in other language servers", () => {
    const cases: Array<[string, Extension, string, string]> = [
      ["python", python(), "def f(x: str) -> int:\n    return x", "str"],
      ["rust", StreamLanguage.define(rustMode), "fn f(x: i32) -> u64 { 0 }", "i32"],
      ["go", StreamLanguage.define(goMode), "func f(x string) int { return 0 }", "string"],
    ];
    for (const [language, extension, doc, primitive] of cases) {
      const state = EditorState.create({ doc, extensions: [extension] });
      expect(linkableWordAt(state, doc.indexOf(primitive) + 1, language)).toBeNull();
    }
  });

  it("skips keyword tokens from legacy stream parsers", () => {
    const doc = "func f() { return }";
    const state = EditorState.create({
      doc,
      extensions: [StreamLanguage.define(goMode)],
    });

    expect(linkableWordAt(state, doc.indexOf("func") + 1, "go")).toBeNull();
    expect(linkableWordAt(state, doc.indexOf("f()") + 1, "go")).not.toBeNull();
  });
});

describe("codeIntelHoverRequest", () => {
  const doc = "interface Port { name: string }\nconst port: Port = load();";

  it("returns a request for a symbol the user can jump to", () => {
    const state = jsStateOf(doc);
    const offset = doc.lastIndexOf("Port") + 1;
    const lineStart = doc.indexOf("\n") + 1;

    expect(codeIntelHoverRequest(state, offset, "typescript")).toEqual({
      line: 2,
      column: offset - lineStart + 1,
      text: "Port",
    });
  });

  it("skips builtins, keywords, and strings so no host parse is triggered", () => {
    const state = jsStateOf(doc);

    expect(codeIntelHoverRequest(state, doc.indexOf("string") + 1, "typescript")).toBeNull();
    expect(codeIntelHoverRequest(state, doc.indexOf("interface") + 1, "typescript")).toBeNull();
    expect(codeIntelHoverRequest(state, doc.indexOf(";"), "typescript")).toBeNull();
  });
});
